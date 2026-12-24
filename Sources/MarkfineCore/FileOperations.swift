import Darwin
import Foundation

public enum FileOperationFailure: Error, CustomStringConvertible {
    case invalidName, exists, changed, unsupported, insideSource, io(Int32)
    public var description: String {
        switch self {
        case .invalidName: return "文件名称无效"
        case .exists: return "已有同名文件或文件夹"
        case .changed: return "文件或目标目录已改变"
        case .unsupported: return "不支持此文件类型或符号链接"
        case .insideSource: return "不能将文件夹复制到其自身内部"
        case .io(let code): return "文件操作失败（\(code)）"
        }
    }
}

/// All paths here originate in native file selection or a descriptor-verified
/// workspace entry. Operations recheck the identities captured at selection.
public struct FileOperationItem: Sendable, Equatable {
    public let url: URL
    public let identity: FileIdentity
    public let parentIdentity: FileIdentity
    public let directory: Bool
    public init(_ url: URL, expectedIdentity: FileIdentity? = nil, expectedParent: FileIdentity? = nil) throws {
        guard url.isFileURL, url.host == nil || url.host == "" || url.host == "localhost",
              url.query == nil, url.fragment == nil, url.user == nil, url.password == nil else { throw FileStoreFailure.invalidURL }
        let path = url.standardizedFileURL
        let parent = try PinnedDirectory(path.deletingLastPathComponent())
        var info = stat()
        guard fstatat(parent.fd.value, path.lastPathComponent, &info, AT_SYMLINK_NOFOLLOW) == 0 else { throw FileOperationFailure.io(errno) }
        let type = info.st_mode & S_IFMT
        guard type == S_IFREG || type == S_IFDIR else { throw FileOperationFailure.unsupported }
        let identity = FileIdentity(info)
        guard expectedIdentity == nil || expectedIdentity == identity,
              expectedParent == nil || expectedParent == parent.identity else { throw FileOperationFailure.changed }
        try parent.verifyLocation()
        self.url = path; self.identity = identity; self.parentIdentity = parent.identity; directory = type == S_IFDIR
    }
    public func verify() throws {
        _ = try FileOperationItem(url, expectedIdentity: identity, expectedParent: parentIdentity)
    }
    fileprivate func parent() throws -> PinnedDirectory {
        let result = try PinnedDirectory(url.deletingLastPathComponent())
        guard result.identity == parentIdentity else { throw FileOperationFailure.changed }
        return result
    }
    fileprivate func folder() throws -> PinnedDirectory {
        guard directory else { throw FileOperationFailure.unsupported }
        try verify()
        let result = try PinnedDirectory(url)
        guard result.identity == identity else { throw FileOperationFailure.changed }
        return result
    }
}

public enum FileOperations {
    private static func component(_ name: String) -> Bool {
        !name.isEmpty && name != "." && name != ".." && name.utf8.count <= 255 &&
            !name.contains("/") && name.rangeOfCharacter(from: .controlCharacters) == nil
    }
    public static func markdownName(_ input: String) throws -> String {
        let name = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard component(name), !name.contains("\\"), !name.contains(":") else { throw FileOperationFailure.invalidName }
        let suffix = (name as NSString).pathExtension.lowercased()
        let result = ["md", "markdown"].contains(suffix) || name.lowercased() == ".md" || name.lowercased() == ".markdown" ? name : name + ".md"
        let basename = String(result.dropLast(result.lowercased().hasSuffix(".markdown") ? 9 : 3))
        guard component(result), !basename.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              basename != ".", basename != ".." else { throw FileOperationFailure.invalidName }
        return result
    }
    public static func child(_ directory: FileOperationItem, name: String) throws -> FileOperationItem? {
        guard component(name) else { throw FileOperationFailure.invalidName }
        let pinned = try directory.folder()
        var info = stat()
        if fstatat(pinned.fd.value, name, &info, AT_SYMLINK_NOFOLLOW) != 0 {
            if errno == ENOENT { return nil }
            throw FileOperationFailure.io(errno)
        }
        return try FileOperationItem(directory.url.appendingPathComponent(name), expectedIdentity: FileIdentity(info), expectedParent: pinned.identity)
    }
    public static func createMarkdown(in directory: FileOperationItem, name input: String) throws -> FileOperationItem {
        let name = try markdownName(input), pinned = try directory.folder()
        try pinned.verifyLocation()
        let raw = openat(pinned.fd.value, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o666)
        guard raw >= 0 else { throw errno == EEXIST ? FileOperationFailure.exists : FileOperationFailure.io(errno) }
        let file = OwnedFD(raw)
        var info = stat()
        guard fstat(file.value, &info) == 0, fsync(file.value) == 0 else { throw FileOperationFailure.io(errno) }
        return try FileOperationItem(directory.url.appendingPathComponent(name), expectedIdentity: FileIdentity(info), expectedParent: pinned.identity)
    }
    public static func renameMarkdown(_ item: FileOperationItem, to input: String) throws -> FileOperationItem {
        guard !item.directory, WorkspaceStore.isMarkdown(item.url) else { throw FileOperationFailure.unsupported }
        let name = try markdownName(input), parent = try item.parent()
        if name == item.url.lastPathComponent { try item.verify(); return item }
        try item.verify(); try parent.verifyLocation()
        let oldName = item.url.lastPathComponent
        // On a case-insensitive volume a case-only rename refers to the same
        // inode. Other existing names are never replaced.
        var target = stat()
        let exists = fstatat(parent.fd.value, name, &target, AT_SYMLINK_NOFOLLOW) == 0
        let caseOnly = exists && FileIdentity(target) == item.identity && oldName.caseInsensitiveCompare(name) == .orderedSame
        let result = caseOnly ? renameat(parent.fd.value, oldName, parent.fd.value, name)
            : renameatx_np(parent.fd.value, oldName, parent.fd.value, name, UInt32(RENAME_EXCL))
        guard result == 0 else { throw errno == EEXIST ? FileOperationFailure.exists : FileOperationFailure.io(errno) }
        return try FileOperationItem(item.url.deletingLastPathComponent().appendingPathComponent(name), expectedIdentity: item.identity, expectedParent: parent.identity)
    }
    public static func children(_ directory: FileOperationItem) throws -> [String] {
        let parent = try directory.folder()
        let raw = openat(parent.fd.value, ".", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard raw >= 0 else { throw FileOperationFailure.io(errno) }
        guard let stream = fdopendir(raw) else { Darwin.close(raw); throw FileOperationFailure.io(errno) }
        defer { closedir(stream) }
        var names: [String] = []
        while let entry = readdir(stream) {
            let name = withUnsafePointer(to: &entry.pointee.d_name) { pointer in
                pointer.withMemoryRebound(to: CChar.self, capacity: Int(entry.pointee.d_namlen) + 1) { String(cString: $0) }
            }
            if name != "." && name != ".." { names.append(name) }
        }
        return names.sorted { $0.localizedStandardCompare($1) == .orderedAscending }
    }
    /// Walk the selected destination's actual ancestry, including volume and
    /// case aliases that cannot be decided from the spelling of a path.
    public static func containsDirectory(_ source: FileOperationItem, destination: FileOperationItem) throws -> Bool {
        let folder = try destination.folder()
        try source.verify()
        let first = openat(folder.fd.value, ".", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard first >= 0 else { throw FileOperationFailure.io(errno) }
        var current = OwnedFD(first), identity = folder.identity
        for _ in 0..<1024 {
            if identity == source.identity { return true }
            let next = openat(current.value, "..", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            guard next >= 0 else { throw FileOperationFailure.io(errno) }
            let parent = OwnedFD(next)
            var info = stat()
            guard fstat(parent.value, &info) == 0 else { throw FileOperationFailure.io(errno) }
            let parentIdentity = FileIdentity(info)
            if identity == parentIdentity {
                try folder.verifyLocation(); try source.verify()
                return false
            }
            current = parent; identity = parentIdentity
        }
        throw FileOperationFailure.changed
    }
    public static func makeDirectory(in directory: FileOperationItem, name: String) throws -> FileOperationItem {
        guard component(name) else { throw FileOperationFailure.invalidName }
        let parent = try directory.folder()
        try parent.verifyLocation()
        guard mkdirat(parent.fd.value, name, 0o755) == 0 else { throw errno == EEXIST ? FileOperationFailure.exists : FileOperationFailure.io(errno) }
        return try FileOperationItem(directory.url.appendingPathComponent(name), expectedParent: parent.identity)
    }
    static func beginClone(in directory: FileOperationItem, name: String) throws -> FileOperationItem {
        let parent = try directory.folder()
        var info = stat()
        if fstatat(parent.fd.value, name, &info, AT_SYMLINK_NOFOLLOW) == 0 { throw GitFailure.destinationExists }
        guard errno == ENOENT else { throw FileOperationFailure.io(errno) }
        let staging = ".markfine-clone-" + UUID().uuidString
        try parent.verifyLocation()
        guard mkdirat(parent.fd.value, staging, 0o700) == 0 else { throw FileOperationFailure.io(errno) }
        return try FileOperationItem(directory.url.appendingPathComponent(staging), expectedParent: parent.identity)
    }
    static func finishClone(_ stage: FileOperationItem, in directory: FileOperationItem, name: String) throws -> FileOperationItem {
        let parent = try directory.folder()
        guard stage.directory, stage.parentIdentity == parent.identity,
              stage.url.lastPathComponent.hasPrefix(".markfine-clone-") else { throw GitFailure.stale }
        try stage.verify(); try parent.verifyLocation()
        guard renameatx_np(parent.fd.value, stage.url.lastPathComponent, parent.fd.value, name, UInt32(RENAME_EXCL)) == 0 else {
            throw errno == EEXIST ? GitFailure.destinationExists : FileOperationFailure.io(errno)
        }
        return try FileOperationItem(directory.url.appendingPathComponent(name), expectedIdentity: stage.identity, expectedParent: parent.identity)
    }
    public static func copyFile(_ source: FileOperationItem, into directory: FileOperationItem, name: String,
                                replacing: FileOperationItem? = nil) throws -> FileOperationItem {
        guard component(name), !source.directory else { throw FileOperationFailure.unsupported }
        let parent = try directory.folder(), sourceParent = try source.parent()
        if let replacing {
            guard !replacing.directory, replacing.url.path == directory.url.appendingPathComponent(name).path,
                  replacing.parentIdentity == parent.identity, replacing.identity != source.identity else { throw FileOperationFailure.changed }
            try replacing.verify()
        }
        let input = openat(sourceParent.fd.value, source.url.lastPathComponent, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard input >= 0 else { throw FileOperationFailure.io(errno) }
        let sourceFD = OwnedFD(input)
        var before = stat()
        guard fstat(input, &before) == 0, before.st_mode & S_IFMT == S_IFREG, FileIdentity(before) == source.identity else { throw FileOperationFailure.changed }
        let temporary = ".markfine-copy-" + UUID().uuidString
        let raw = openat(parent.fd.value, temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard raw >= 0 else { throw FileOperationFailure.io(errno) }
        let output = OwnedFD(raw)
        var committed = false
        defer { if !committed { _ = unlinkat(parent.fd.value, temporary, 0) }; _ = sourceFD; _ = output }
        guard fcopyfile(input, raw, nil, copyfile_flags_t(COPYFILE_ALL)) == 0, fsync(raw) == 0 else { throw FileOperationFailure.io(errno) }
        var after = stat(), actual = stat()
        guard fstat(input, &after) == 0, FileIdentity(after) == source.identity, before.st_size == after.st_size,
              before.st_mtimespec.tv_sec == after.st_mtimespec.tv_sec, before.st_mtimespec.tv_nsec == after.st_mtimespec.tv_nsec,
              before.st_ctimespec.tv_sec == after.st_ctimespec.tv_sec, before.st_ctimespec.tv_nsec == after.st_ctimespec.tv_nsec,
              fstatat(sourceParent.fd.value, source.url.lastPathComponent, &actual, AT_SYMLINK_NOFOLLOW) == 0,
              FileIdentity(actual) == source.identity else { throw FileOperationFailure.changed }
        try sourceParent.verifyLocation(); try parent.verifyLocation()
        if let replacing { try replacing.verify() }
        let result = replacing == nil
            ? renameatx_np(parent.fd.value, temporary, parent.fd.value, name, UInt32(RENAME_EXCL))
            : renameat(parent.fd.value, temporary, parent.fd.value, name)
        guard result == 0 else { throw errno == EEXIST ? FileOperationFailure.exists : FileOperationFailure.io(errno) }
        committed = true
        var info = stat(); guard fstat(raw, &info) == 0 else { throw FileOperationFailure.io(errno) }
        return try FileOperationItem(directory.url.appendingPathComponent(name), expectedIdentity: FileIdentity(info), expectedParent: parent.identity)
    }
    public static func keepBothName(_ name: String, directory: Bool, number: Int) -> String {
        let ext = directory ? "" : (name as NSString).pathExtension
        let stem = ext.isEmpty ? name : (name as NSString).deletingPathExtension
        return "\(stem) \(number)" + (ext.isEmpty ? "" : ".\(ext)")
    }
    public static func trash(_ item: FileOperationItem) throws {
        guard item.url.path != "/" else { throw FileOperationFailure.unsupported }
        var coordinatorError: NSError?, result: Result<Void, Error>?
        NSFileCoordinator(filePresenter: nil).coordinate(writingItemAt: item.url, options: .forDeleting, error: &coordinatorError) { url in
            result = Result {
                guard url.path == item.url.path else { throw FileOperationFailure.changed }
                try item.verify()
                try FileManager.default.trashItem(at: url, resultingItemURL: nil)
            }
        }
        if let result { try result.get() }
        else { throw coordinatorError ?? FileOperationFailure.changed }
    }
}
