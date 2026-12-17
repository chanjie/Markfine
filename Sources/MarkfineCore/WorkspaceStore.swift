import Foundation
import Darwin

public enum WorkspaceFailure: Error { case unavailable, denied, stale }
public enum WorkspaceRouteFailure: Error { case outside, filtered, unavailable }
public struct WorkspaceEntry: Codable, Sendable {
    public let id: String
    public let name: String
    public let directory: Bool
    public let markdown: Bool
    public let modified: Double?
}
public struct WorkspaceSnapshot: Codable, Sendable {
    public let generation: String
    public let viewID: String
    public let root: WorkspaceEntry
}
public struct WorkspaceFileSelection: Sendable {
    public let url: URL
    public let identity: FileIdentity
    public init(url: URL, identity: FileIdentity) {
        self.url = url
        self.identity = identity
    }
}
public struct WorkspaceFileRoute: Codable, Sendable {
    public struct Branch: Codable, Sendable {
        public let folderID: String
        public let entries: [WorkspaceEntry]
    }
    public let entryID: String
    public let branches: [Branch]
}
public struct WorkspaceImageRoot: Sendable {
    public let root: URL
    public let identity: FileIdentity

    public func relativeDirectory(containing document: URL) -> String? {
        // document is the canonical URL captured by FileDocumentStore, not a new
        // observation of the directory name which may have been replaced.
        let directory = document.deletingLastPathComponent().path
        let prefix = root.path == "/" ? "/" : root.path + "/"
        if directory == root.path { return "" }
        return directory.hasPrefix(prefix) ? String(directory.dropFirst(prefix.count)) : nil
    }
}
/// Only native user-chosen roots enter this registry. Web commands use opaque IDs, never filesystem paths.
public actor WorkspaceStore {
    private var root: URL?
    private var generation = UUID().uuidString
    private var rootIdentity: FileIdentity?
    private var viewIDs: [String: (device: UInt64, inode: UInt64, id: String)] = [:]
    private var entries: [String: URL] = [:]
    private var identifiers: [String: String] = [:]
    private var rootFD: Int32 = -1
    public init() {}
    deinit { if rootFD >= 0 { Darwin.close(rootFD) } }
    public static func isMarkdown(_ url: URL) -> Bool { ["md", "markdown"].contains(url.pathExtension.lowercased()) }
    public func open(_ url: URL) throws -> WorkspaceSnapshot {
        guard url.isFileURL, url.host == nil || url.host == "" || url.host == "localhost" else { throw WorkspaceFailure.denied }
        let canonical = url.standardizedFileURL.resolvingSymlinksInPath()
        guard canonical.isFileURL, try canonical.resourceValues(forKeys: [.isDirectoryKey]).isDirectory == true else { throw WorkspaceFailure.unavailable }
        let fd = Darwin.open(canonical.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { throw WorkspaceFailure.denied }
        var info = stat(), named = stat()
        guard fstat(fd, &info) == 0, lstat(canonical.path, &named) == 0, info.st_dev == named.st_dev, info.st_ino == named.st_ino else {
            Darwin.close(fd); throw WorkspaceFailure.stale
        }
        let identity = FileIdentity(info)
        let old = viewIDs[canonical.path], sameDirectory = old?.device == identity.device && old?.inode == identity.inode
        let viewID = sameDirectory ? old!.id : UUID().uuidString
        if sameDirectory && root == canonical {
            Darwin.close(fd) // Reopening the retained folder leaves its tree and opaque IDs intact.
        } else {
            if rootFD >= 0 { Darwin.close(rootFD) }; rootFD = fd
            root = canonical; rootIdentity = identity; generation = UUID().uuidString
            entries.removeAll(); identifiers.removeAll()
        }
        viewIDs[canonical.path] = (identity.device, identity.inode, viewID)
        return WorkspaceSnapshot(generation: generation, viewID: viewID, root: item(canonical, directory: true))
    }
    public func imageRoot() -> WorkspaceImageRoot? {
        guard let root, let rootIdentity else { return nil }
        return WorkspaceImageRoot(root: root, identity: rootIdentity)
    }
    private func item(_ url: URL, directory: Bool, modified: Double? = nil) -> WorkspaceEntry {
        let id = identifiers[url.path] ?? UUID().uuidString
        identifiers[url.path] = id; entries[id] = url
        return WorkspaceEntry(id: id, name: url.lastPathComponent, directory: directory, markdown: !directory && Self.isMarkdown(url), modified: modified)
    }
    private func checked(_ id: String, generation: String) throws -> URL {
        guard generation == self.generation, let root, let url = entries[id] else { throw WorkspaceFailure.stale }
        let canonical = url.standardizedFileURL
        guard canonical.path == root.path || canonical.path.hasPrefix(root.path == "/" ? "/" : root.path + "/") else { throw WorkspaceFailure.denied }
        return canonical
    }
    private func directoryFD(_ url: URL) throws -> Int32 {
        guard let root, rootFD >= 0 else { throw WorkspaceFailure.stale }
        var pinned = stat(), current = stat()
        guard fstat(rootFD, &pinned) == 0, lstat(root.path, &current) == 0, pinned.st_dev == current.st_dev, pinned.st_ino == current.st_ino else { throw WorkspaceFailure.stale }
        guard url.path == root.path || url.path.hasPrefix(root.path == "/" ? "/" : root.path + "/") else { throw WorkspaceFailure.denied }
        let relative = url.path == root.path ? "" : String(url.path.dropFirst(root.path == "/" ? 1 : root.path.count + 1))
        // dup/fcntl would share the directory read cursor and make a second enumeration appear empty.
        var fd = openat(rootFD, ".", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC); guard fd >= 0 else { throw WorkspaceFailure.denied }
        for component in relative.split(separator: "/") {
            let next = openat(fd, String(component), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            Darwin.close(fd); guard next >= 0 else { throw WorkspaceFailure.denied }; fd = next
        }
        return fd
    }
    public func children(_ id: String, generation: String, showAll: Bool) throws -> [WorkspaceEntry] {
        let url = try checked(id, generation: generation)
        let fd = try directoryFD(url)
        guard let stream = fdopendir(fd) else { Darwin.close(fd); throw WorkspaceFailure.denied }; defer { closedir(stream) }
        var result: [WorkspaceEntry] = []
        while let entry = readdir(stream) {
            let name = withUnsafePointer(to: &entry.pointee.d_name) { pointer in pointer.withMemoryRebound(to: CChar.self, capacity: Int(entry.pointee.d_namlen) + 1) { String(cString: $0) } }
            if name == "." || name == ".." || !showAll && name.hasPrefix(".") { continue }
            var info = stat(); guard fstatat(fd, name, &info, AT_SYMLINK_NOFOLLOW) == 0 else { continue }
            let child = url.appendingPathComponent(name)
            let package = ["app", "bundle", "framework", "photoslibrary"].contains(child.pathExtension.lowercased())
            let directory = info.st_mode & S_IFMT == S_IFDIR && !package
            if directory || showAll || Self.isMarkdown(child) { result.append(item(child, directory: directory, modified: Double(info.st_mtimespec.tv_sec) * 1000 + Double(info.st_mtimespec.tv_nsec) / 1_000_000)) }
        }
        return result.sorted { a, b in a.directory != b.directory ? a.directory : a.name.localizedStandardCompare(b.name) == .orderedAscending }
    }
    public func file(_ id: String, generation: String) throws -> URL {
        try fileSelection(id, generation: generation).url
    }
    public func fileSelection(_ id: String, generation: String) throws -> WorkspaceFileSelection {
        let url = try checked(id, generation: generation)
        let fd = try directoryFD(url.deletingLastPathComponent()); defer { Darwin.close(fd) }
        var info = stat(); guard fstatat(fd, url.lastPathComponent, &info, AT_SYMLINK_NOFOLLOW) == 0, info.st_mode & S_IFMT == S_IFREG else { throw WorkspaceFailure.denied }
        return WorkspaceFileSelection(url: url, identity: FileIdentity(info))
    }

    /// Accepts only a native-registered document URL and identity, never a path from the WebView.
    public func route(to selection: WorkspaceFileSelection, generation: String, showAll: Bool,
                      reveal: Bool) throws -> WorkspaceFileRoute {
        guard generation == self.generation, let root else { throw WorkspaceFailure.stale }
        let target = selection.url
        let prefix = root.path == "/" ? "/" : root.path + "/"
        guard target.path.hasPrefix(prefix) else { throw WorkspaceRouteFailure.outside }
        let components = target.path.dropFirst(prefix.count).split(separator: "/")
        guard let leaf = components.last else { throw WorkspaceRouteFailure.outside }
        let file = item(target, directory: false)
        do { try verifyFile(file.id, generation: generation, identity: selection.identity) }
        catch { throw WorkspaceRouteFailure.unavailable }
        if !showAll && (!Self.isMarkdown(target) || components.contains { $0.hasPrefix(".") }) {
            throw WorkspaceRouteFailure.filtered
        }
        guard reveal else { return WorkspaceFileRoute(entryID: file.id, branches: []) }
        var branches: [WorkspaceFileRoute.Branch] = []
        var entry = item(root, directory: true)
        for component in components {
            let siblings = try children(entry.id, generation: generation, showAll: showAll)
            branches.append(.init(folderID: entry.id, entries: siblings))
            guard let child = siblings.first(where: { $0.name == component }) else { throw WorkspaceRouteFailure.unavailable }
            if child.id == file.id { break }
            guard child.directory else { throw WorkspaceRouteFailure.unavailable }
            entry = child
        }
        guard branches.last?.entries.contains(where: { $0.id == file.id && $0.name == leaf }) == true else {
            throw WorkspaceRouteFailure.unavailable
        }
        try verifyFile(file.id, generation: generation, identity: selection.identity)
        return WorkspaceFileRoute(entryID: file.id, branches: branches)
    }
    /// Refresh only already-displayed opaque entries. No recursive scan or content reads.
    public func modificationDates(_ ids: [String], generation: String) throws -> [String: Double] {
        guard generation == self.generation, ids.count <= 4096 else { throw WorkspaceFailure.stale }
        var result: [String: Double] = [:]
        for id in Set(ids) {
            guard let url = entries[id] else { throw WorkspaceFailure.denied }
            let fd = try directoryFD(url.deletingLastPathComponent()); defer { Darwin.close(fd) }
            var info = stat()
            if fstatat(fd, url.lastPathComponent, &info, AT_SYMLINK_NOFOLLOW) == 0 { result[id] = Double(info.st_mtimespec.tv_sec) * 1000 + Double(info.st_mtimespec.tv_nsec) / 1_000_000 }
        }
        return result
    }
    /// Re-check after document I/O, so a root/ancestor replacement cannot swap the selected object.
    public func verifyFile(_ id: String, generation: String, identity: FileIdentity) throws {
        let url = try checked(id, generation: generation), fd = try directoryFD(url.deletingLastPathComponent()); defer { Darwin.close(fd) }
        var info = stat()
        guard fstatat(fd, url.lastPathComponent, &info, AT_SYMLINK_NOFOLLOW) == 0, info.st_mode & S_IFMT == S_IFREG,
              UInt64(truncatingIfNeeded: info.st_dev) == identity.device, UInt64(info.st_ino) == identity.inode else { throw WorkspaceFailure.stale }
    }
}
