import CoreServices
import Foundation

/// Event-based repository refresh for both linked Git directories and the
/// worktree. The OS supplies invalidations; nothing here enumerates subtrees.
@MainActor
final class GitChangeMonitor {
    private var stream: FSEventStreamRef?
    private var locations: [String] = []
    var changed: (() -> Void)?

    func watch(_ paths: [URL]) {
        let paths = Array(Set(paths.map(\.path))).sorted()
        guard paths != locations else { return }
        stop(); locations = paths
        guard !paths.isEmpty, !paths.contains("/") else { return }
        var context = FSEventStreamContext(version: 0, info: Unmanaged.passUnretained(self).toOpaque(),
                                           retain: nil, release: nil, copyDescription: nil)
        let callback: FSEventStreamCallback = { _, info, _, _, _, _ in
            guard let info else { return }
            let monitor = Unmanaged<GitChangeMonitor>.fromOpaque(info).takeUnretainedValue()
            MainActor.assumeIsolated { monitor.changed?() }
        }
        guard let stream = FSEventStreamCreate(nil, callback, &context, paths as CFArray, FSEventStreamEventId(kFSEventStreamEventIdSinceNow),
            0.35, FSEventStreamCreateFlags(kFSEventStreamCreateFlagFileEvents | kFSEventStreamCreateFlagWatchRoot)) else { return }
        FSEventStreamSetDispatchQueue(stream, .main)
        if FSEventStreamStart(stream) { self.stream = stream }
        else { FSEventStreamInvalidate(stream); FSEventStreamRelease(stream) }
    }
    func stop() {
        if let stream { FSEventStreamStop(stream); FSEventStreamInvalidate(stream); FSEventStreamRelease(stream); self.stream = nil }
        locations = []
    }
}
