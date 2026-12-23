import AppKit
import MarkfineCore

@MainActor
final class WorkspaceFilePaste {
    enum Decision: Equatable { case keepBoth, replace, cancel }
    enum Remaining { case same, individually, cancel }
    private enum Stopped: Error { case cancelled, stale }
    struct Report {
        var completed: [String] = []
        var skipped: [String] = []
        var failures: [String] = []
        var stopped = false
    }
    private let store: WorkspaceStore
    private let scope: WorkspaceOperation
    private var strategy: Decision?
    private var firstConflict = true
    private var report = Report()
    private let conflict: (FileOperationItem, FileOperationItem) async -> Decision
    private let remaining: (Decision) async -> Remaining
    private let replace: (FileOperationItem, FileOperationItem, String, FileOperationItem) async throws -> Void
    private let describe: (Error) -> String

    init(store: WorkspaceStore, scope: WorkspaceOperation,
         conflict: @escaping (FileOperationItem, FileOperationItem) async -> Decision,
         remaining: @escaping (Decision) async -> Remaining,
         replace: @escaping (FileOperationItem, FileOperationItem, String, FileOperationItem) async throws -> Void,
         describe: @escaping (Error) -> String) {
        self.store = store; self.scope = scope; self.conflict = conflict; self.remaining = remaining
        self.replace = replace; self.describe = describe
    }

    func run(_ urls: [URL]) async -> Report {
        for url in urls {
            if report.stopped { report.skipped.append(url.lastPathComponent); continue }
            do {
                let item = try await Task.detached { try FileOperationItem(url) }.value
                try await copy(item, into: scope.target, label: item.url.lastPathComponent)
            } catch Stopped.cancelled { report.stopped = true; report.skipped.append(url.lastPathComponent) }
            catch Stopped.stale { report.stopped = true; report.failures.append(url.lastPathComponent + ": " + describe(WorkspaceFailure.stale)) }
            catch { report.failures.append(url.lastPathComponent + ": " + describe(error)) }
        }
        return report
    }

    private func verifyScope() async throws {
        do { try await store.verifyOperation(scope) }
        catch { throw Stopped.stale }
    }
    private func copy(_ source: FileOperationItem, into directory: FileOperationItem, label: String) async throws {
        try await verifyScope()
        if source.directory {
            let prefix = source.url.path == "/" ? "/" : source.url.path + "/"
            guard directory.identity != source.identity, !directory.url.path.hasPrefix(prefix) else { throw FileOperationFailure.insideSource }
        }
        var name = source.url.lastPathComponent
        var existing: FileOperationItem?
        do { existing = try await store.pasteChild(directory, scope: scope, name: name) }
        catch is WorkspaceFailure { throw Stopped.stale }
        if let found = existing {
            let decision: Decision
            if let strategy { decision = strategy } else { decision = await conflict(source, found) }
            try await verifyScope()
            if decision == .cancel { throw Stopped.cancelled }
            if firstConflict {
                firstConflict = false
                switch await remaining(decision) {
                case .same: strategy = decision
                case .individually: break
                case .cancel: throw Stopped.cancelled
                }
                try await verifyScope()
            }
            if decision == .keepBoth {
                var available = false
                for number in 2...10_000 {
                    name = FileOperations.keepBothName(source.url.lastPathComponent, directory: source.directory, number: number)
                    if try await store.pasteChild(directory, scope: scope, name: name) == nil { available = true; break }
                }
                guard available else { throw FileOperationFailure.exists }
                existing = nil
            } else {
                guard source.directory == found.directory else { throw FileOperationFailure.unsupported }
                if source.identity == found.identity { report.skipped.append(label); return }
            }
        }
        do {
            if source.directory {
                let target: FileOperationItem
                if let existing { try existing.verify(); target = existing }
                else { target = try await store.pasteDirectory(directory, scope: scope, name: name) }
                let names = try await Task.detached { try FileOperations.children(source) }.value
                let failedBefore = report.failures.count, skippedBefore = report.skipped.count
                for childName in names {
                    let childLabel = label + "/" + childName
                    do {
                        guard let child = try await Task.detached(operation: { try FileOperations.child(source, name: childName) }).value else { throw FileOperationFailure.changed }
                        try await copy(child, into: target, label: childLabel)
                    } catch let stop as Stopped { throw stop }
                    catch { report.failures.append(childLabel + ": " + describe(error)) }
                }
                if report.failures.count == failedBefore && report.skipped.count == skippedBefore { report.completed.append(label) }
            } else if let existing {
                try await replace(source, directory, name, existing)
                report.completed.append(label)
            } else {
                _ = try await store.pasteFile(source, directory: directory, scope: scope, name: name, replacing: nil)
                report.completed.append(label)
            }
        } catch is WorkspaceFailure { throw Stopped.stale }
    }
}
