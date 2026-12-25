import Darwin
import Foundation
import MarkfineCore

/// One directory observation per parent, and one file observation per opened
/// path. No periodic document reads. A parent event catches atomic replacement
/// even when the previous file descriptor still names the old inode.
@MainActor
final class DocumentWatcher {
    private struct Watch {
        let source: any DispatchSourceFileSystemObject
        let identity: UInt64
        let device: UInt64
    }
    private struct Location: Equatable {
        let url: URL
        let parent: FileIdentity
    }
    private var locations: [String: Location] = [:]
    private var files: [String: Watch] = [:]
    private var directories: [URL: Watch] = [:]
    private var pending: Set<String> = []
    private var debounce: Task<Void, Never>?
    var changed: ((Set<String>) -> Void)?

    func update(_ documents: [FileDocumentMetadata]) {
        let next: [String: Location] = Dictionary(uniqueKeysWithValues: documents.compactMap { document in
            guard let url = document.url, let parent = document.parentIdentity else { return nil }
            return (document.id, Location(url: url, parent: parent))
        })
        for id in Array(files.keys) where next[id] != locations[id] { files.removeValue(forKey: id)?.source.cancel() }
        locations = next
        let parents = Set(next.values.map { $0.url.deletingLastPathComponent() })
        for path in Array(directories.keys) where !parents.contains(path) { directories.removeValue(forKey: path)?.source.cancel() }
        for (id, location) in locations { rebind(id, location: location) }
    }

    private func rebind(_ id: String, location: Location) {
        let parent = location.url.deletingLastPathComponent()
        var directoryInfo = stat()
        guard lstat(parent.path, &directoryInfo) == 0, directoryInfo.st_mode & S_IFMT == S_IFDIR,
              UInt64(truncatingIfNeeded: directoryInfo.st_dev) == location.parent.device,
              UInt64(directoryInfo.st_ino) == location.parent.inode else {
            files.removeValue(forKey: id)?.source.cancel(); return
        }
        if !matches(directories[parent], directoryInfo) {
            directories.removeValue(forKey: parent)?.source.cancel()
            directories[parent] = makeWatch(parent, directory: true, expected: directoryInfo) { [weak self] in
                guard let self else { return }
                let affected = self.locations.filter { $0.value.url.deletingLastPathComponent() == parent }
                for (id, location) in affected { self.rebind(id, location: location) }
                self.schedule(Set(affected.keys))
            }
        }
        var fileInfo = stat()
        guard lstat(location.url.path, &fileInfo) == 0, fileInfo.st_mode & S_IFMT == S_IFREG else {
            files.removeValue(forKey: id)?.source.cancel(); return
        }
        if matches(files[id], fileInfo) { return }
        files.removeValue(forKey: id)?.source.cancel()
        files[id] = makeWatch(location.url, directory: false, expected: fileInfo) { [weak self] in
            guard let self, let location = self.locations[id] else { return }
            self.rebind(id, location: location)
            self.schedule([id])
        }
    }

    private func matches(_ watch: Watch?, _ info: stat) -> Bool {
        watch?.identity == UInt64(info.st_ino) && watch?.device == UInt64(truncatingIfNeeded: info.st_dev)
    }
    private func makeWatch(_ url: URL, directory: Bool, expected: stat, event: @escaping @MainActor () -> Void) -> Watch? {
        let fd = Darwin.open(url.path, O_EVTONLY | O_NOFOLLOW | O_CLOEXEC | (directory ? O_DIRECTORY : 0))
        guard fd >= 0 else { return nil }
        var info = stat()
        guard fstat(fd, &info) == 0, expected.st_dev == info.st_dev, expected.st_ino == info.st_ino else {
            Darwin.close(fd); return nil
        }
        let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd,
            eventMask: [.write, .extend, .attrib, .link, .rename, .delete, .revoke], queue: .main)
        source.setEventHandler { Task { @MainActor in event() } }
        source.setCancelHandler { Darwin.close(fd) }
        source.resume()
        return Watch(source: source, identity: UInt64(info.st_ino), device: UInt64(truncatingIfNeeded: info.st_dev))
    }

    private func schedule(_ ids: Set<String>) {
        pending.formUnion(ids)
        guard debounce == nil else { return }
        debounce = Task { @MainActor [weak self] in
            do { try await Task.sleep(for: .milliseconds(200)) } catch { return }
            guard let self else { return }
            let ids = self.pending.intersection(self.locations.keys); self.pending.removeAll(); self.debounce = nil
            if !ids.isEmpty { self.changed?(ids) }
        }
    }
    func stop() {
        debounce?.cancel(); debounce = nil; pending.removeAll()
        for watch in files.values { watch.source.cancel() }
        for watch in directories.values { watch.source.cancel() }
        files.removeAll(); directories.removeAll(); locations.removeAll()
    }
}
