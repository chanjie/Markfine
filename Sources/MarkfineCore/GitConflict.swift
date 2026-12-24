import Darwin
import Foundation

public struct GitConflictBlock: Sendable {
    public let line: Int
    public let current: String
    public let ancestor: String
    public let incoming: String
    fileprivate let hasAncestor: Bool
}
public struct GitConflictDraft: Sendable {
    public let path: String
    public let sections: [String]
    public let blocks: [GitConflictBlock]
    public let current: String?
    public let ancestor: String?
    public let incoming: String?
    public let savedResult: String?
    public let canRebuildBlocks: Bool
    public var encodingName: String { encoding.name }
    fileprivate let repository: GitRepositoryIdentity
    fileprivate let encoding: TextFileEncoding
    fileprivate let separator: String
    fileprivate let markerSize: Int
    fileprivate let stages: [Int: String]
    fileprivate let disk: DiskStamp?
}
public enum GitConflictChoice: Sendable { case current, incoming, both, savedResult, edited(String) }
public enum GitConflictWrite: Sendable { case resolved, saved(GitConflictDraft, warning: String?) }

extension GitRepository {
    public func conflict(at path: String, scratch: URL) async throws -> GitConflictDraft {
        try await enter(); defer { running = false }
        try Self.checkedPath(path)
        let stages = try await conflictStages(path)
        let (directory, url) = try worktreeFile(path)
        let disk = try ReadFile(directory: directory, name: url.lastPathComponent, allowMissing: true)
        let working = try disk.map { try decodeConflict($0.data) }

        func blob(_ stage: Int) async throws -> (String, TextFileEncoding)? {
            guard let hash = stages[stage] else { return nil }
            let bytes = try await output(["cat-file", "blob", hash], limit: TextDocument.maximumBytes).data
            return try decodeConflict(bytes)
        }
        let ancestor = try await blob(1), current = try await blob(2), incoming = try await blob(3)
        let encoding = working?.1 ?? current?.1 ?? incoming?.1 ?? ancestor?.1 ?? .utf8
        let source = working?.0 ?? current?.0 ?? incoming?.0 ?? ""
        let lineEnding = source.range(of: #"\r\n|\n|\r"#, options: .regularExpression).map { String(source[$0]) } ?? "\n"
        let markerSize = try await conflictMarkerSize(path)
        var merged = try await mergeText(current: current?.0 ?? "", ancestor: ancestor?.0 ?? "", incoming: incoming?.0 ?? "", scratch: scratch)
        var savedResult: String?
        var canRebuildBlocks = false
        if let text = working?.0 {
            let saved = try GitConflictDraft.parse(text, markerSize: markerSize)
            if saved.blocks.isEmpty {
                // The worktree may already hold an externally resolved result.
                // Never replace it by regenerating conflicts from the index.
                savedResult = text
                canRebuildBlocks = !merged.blocks.isEmpty && (text == current?.0 || text == incoming?.0)
            } else {
                var expected = merged.blocks[...]
                let verified = try saved.blocks.map { block -> GitConflictBlock in
                    let candidates = expected.indices.filter { index in
                        let candidate = expected[index]
                        return candidate.current == block.current && candidate.incoming == block.incoming &&
                            (!block.hasAncestor || candidate.ancestor == block.ancestor)
                    }
                    guard candidates.count == 1, let index = candidates.first else { throw GitFailure.unmatchedConflict }
                    let matching = expected[index]
                    expected = expected[expected.index(after: index)...]
                    return GitConflictBlock(line: block.line, current: block.current, ancestor: matching.ancestor,
                                            incoming: block.incoming, hasAncestor: true)
                }
                merged = (saved.sections, verified)
            }
        }
        try directory.verifyLocation()
        guard try await conflictStages(path) == stages else { throw GitFailure.stale }
        return GitConflictDraft(path: path, sections: merged.sections, blocks: merged.blocks, current: current?.0,
                                ancestor: ancestor?.0, incoming: incoming?.0, savedResult: savedResult, canRebuildBlocks: canRebuildBlocks,
                                repository: identity, encoding: encoding,
                                separator: lineEnding, markerSize: markerSize, stages: stages, disk: disk?.stamp)
    }

    public func saveConflict(_ draft: GitConflictDraft, choices: [GitConflictChoice?], whole: GitConflictChoice? = nil,
                             rebuild: Bool = false, resolve: Bool) async throws -> GitConflictWrite {
        try await enter(); defer { running = false }
        guard draft.repository == identity, try await conflictStages(draft.path) == draft.stages else { throw GitFailure.stale }
        let (directory, url) = try worktreeFile(draft.path)
        let before = try ReadFile(directory: directory, name: url.lastPathComponent, allowMissing: true)
        if let previous = draft.disk {
            guard let observed = before?.stamp, observed.matchesBaseline(previous) else { throw GitFailure.stale }
        } else if before != nil { throw GitFailure.stale }
        let text: String?
        if let whole {
            switch whole {
            case .current: text = draft.current
            case .incoming: text = draft.incoming
            case .savedResult:
                guard let previous = draft.savedResult else { throw GitFailure.stale }
                text = previous
            default: throw GitFailure.invalidReference
            }
        } else {
            guard draft.savedResult == nil || rebuild && draft.canRebuildBlocks, !draft.blocks.isEmpty || draft.current != nil && draft.incoming != nil,
                  choices.count == draft.blocks.count, !resolve || choices.allSatisfy({ $0 != nil }) else { throw GitFailure.invalidReference }
            var result = draft.sections[0]
            for (index, block) in draft.blocks.enumerated() {
                switch choices[index] {
                case nil:
                    let markers = GitConflictDraft.savedMarkers
                    result += "\(markers.start)\(draft.separator)\(block.current)\(markers.base)\(draft.separator)\(block.ancestor)\(markers.middle)\(draft.separator)\(block.incoming)\(markers.end)\(draft.separator)"
                case .current: result += block.current
                case .incoming: result += block.incoming
                case .both: result += block.current + block.incoming
                case .savedResult: throw GitFailure.invalidReference
                case .edited(let edited):
                    guard !edited.contains("\0"), edited.utf8.count <= TextDocument.maximumBridgeBytes else { throw GitFailure.invalidReference }
                    result += edited.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
                        .replacingOccurrences(of: "\n", with: draft.separator)
                }
                result += draft.sections[index + 1]
                guard result.utf8.count <= TextDocument.maximumBridgeBytes else { throw FileStoreFailure.tooLarge }
            }
            text = result
        }
        if resolve, let text {
            switch whole {
            case .current, .incoming: break // An exact version from the index, explicitly chosen.
            default:
                guard try GitConflictDraft.parse(text, markerSize: draft.markerSize).blocks.isEmpty else { throw GitFailure.unmatchedConflict }
            }
        }
        let stamp: DiskStamp?
        try await verify()
        guard try await conflictStages(draft.path) == draft.stages else { throw GitFailure.stale }
        if let text {
            let bytes = try draft.encoding.encode(text)
            stamp = bytes == before?.data ? before!.stamp : try FileDocumentStore.write(bytes, to: url, directory: directory, original: before)
        } else if let before {
            let item = try FileOperationItem(url, expectedIdentity: before.stamp.file, expectedParent: directory.identity)
            guard let latest = try ReadFile(directory: directory, name: url.lastPathComponent, allowMissing: false), latest.stamp == before.stamp else { throw GitFailure.stale }
            try FileOperations.trash(item); stamp = nil
        } else { stamp = nil }
        let saved = GitConflictDraft(path: draft.path, sections: draft.sections, blocks: draft.blocks, current: draft.current,
                                     ancestor: draft.ancestor, incoming: draft.incoming, savedResult: draft.savedResult, canRebuildBlocks: draft.canRebuildBlocks,
                                     repository: identity, encoding: draft.encoding,
                                     separator: draft.separator, markerSize: draft.markerSize, stages: draft.stages, disk: stamp)
        if resolve {
            do {
                try await verify()
                guard try await conflictStages(draft.path) == draft.stages else { throw GitFailure.stale }
                let actual = try ReadFile(directory: directory, name: url.lastPathComponent, allowMissing: true)?.stamp
                guard actual == stamp else { throw GitFailure.stale }
                try await output(["add", "-A", "--", draft.path], timeout: 60)
                let remaining = try await output(["ls-files", "--unmerged", "-z", "--", draft.path], limit: 64 * 1024)
                guard remaining.data.isEmpty else { throw GitFailure.stale }
                return .resolved
            } catch {
                return .saved(saved, warning: String(describing: error))
            }
        }
        return .saved(saved, warning: nil)
    }

    private func decodeConflict(_ data: Data) throws -> (String, TextFileEncoding) {
        do { return try TextFileEncoding.decode(data) } catch { throw GitFailure.binaryConflict }
    }
    private func conflictMarkerSize(_ path: String) async throws -> Int {
        let result = try await output(["check-attr", "-z", "conflict-marker-size", "--", path], limit: 64 * 1024)
        let fields = result.text.components(separatedBy: "\0")
        guard fields.count == 4, fields[0] == path, fields[1] == "conflict-marker-size" else { throw GitFailure.stale }
        return Int(fields[2]).flatMap { $0 > 0 ? $0 : nil } ?? 7
    }
    private func conflictStages(_ path: String) async throws -> [Int: String] {
        let records = try await output(["ls-files", "--unmerged", "-z", "--", path], limit: 64 * 1024)
        var stages: [Int: String] = [:]
        for record in records.text.split(separator: "\0") {
            let row = record.split(separator: "\t", maxSplits: 1), fields = row.first?.split(separator: " ") ?? []
            guard row.count == 2, row[1] == path, fields.count == 3 else { throw GitFailure.stale }
            guard ["100644", "100755"].contains(fields[0]), let stage = Int(fields[2]), (1...3).contains(stage),
                  Self.oid(String(fields[1])), stages[stage] == nil else { throw GitFailure.binaryConflict }
            stages[stage] = String(fields[1])
        }
        guard !stages.isEmpty, stages[2] != nil || stages[3] != nil else { throw GitFailure.stale }
        return stages
    }

    private func mergeText(current: String, ancestor: String, incoming: String, scratch: URL) async throws
        -> (sections: [String], blocks: [GitConflictBlock]) {
        let job = scratch.appendingPathComponent("markfine-merge-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: job, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let directory = try FileOperationItem(job)
        // A private, exclusively created directory. Never follow a replacement
        // or remove an externally populated folder on error.
        let files = ["current", "ancestor", "incoming"].map { job.appendingPathComponent($0) }
        var owned: [FileOperationItem] = []
        defer {
            if (try? directory.verify()) != nil {
                for file in owned where (try? file.verify()) != nil { try? FileManager.default.removeItem(at: file.url) }
                _ = rmdir(job.path)
            }
        }
        for (file, text) in zip(files, [current, ancestor, incoming]) {
            try Data(text.utf8).write(to: file, options: .withoutOverwriting)
            owned.append(try FileOperationItem(file))
        }
        let label = UUID().uuidString
        let result = try await git.run(["merge-file", "--stdout", "--diff3", "--marker-size=32",
                                        "-L", "current-" + label, "-L", "ancestor-" + label, "-L", "incoming-" + label, "--"]
            + files.map(\.path), in: job, timeout: 20, limit: TextDocument.maximumBridgeBytes)
        guard (0...127).contains(result.status), let text = String(data: result.data, encoding: .utf8) else { throw GitFailure.command(result.error) }
        let markers = GitConflictDraft.Markers(start: String(repeating: "<", count: 32) + " current-" + label,
                                               base: String(repeating: "|", count: 32) + " ancestor-" + label,
                                               middle: String(repeating: "=", count: 32),
                                               end: String(repeating: ">", count: 32) + " incoming-" + label)
        return try GitConflictDraft.parse(text, exact: markers)
    }
}

private extension GitConflictDraft {
    struct Markers { let start: String; let base: String; let middle: String; let end: String }
    enum Marker: UInt8 { case start = 60, base = 124, middle = 61, end = 62 }
    static let savedMarkers = Markers(start: "<<<<<<< MARKFINE CURRENT", base: "||||||| MARKFINE ANCESTOR",
                                      middle: "=======", end: ">>>>>>> MARKFINE INCOMING")
    static func parse(_ source: String, exact: Markers? = nil, markerSize: Int = 7) throws -> (sections: [String], blocks: [GitConflictBlock]) {
        var sections: [String] = [], blocks: [GitConflictBlock] = []
        var plain = "", current = "", ancestor = "", incoming = "", line = 0, mode = 0
        var width = 0, hasAncestor = false
        let bytes = source.utf8
        var offset = bytes.startIndex, number = 1
        while offset < bytes.endIndex {
            let end = bytes[offset...].firstIndex { $0 == 10 || $0 == 13 } ?? bytes.endIndex
            var next = end == bytes.endIndex ? end : bytes.index(after: end)
            if end < bytes.endIndex && bytes[end] == 13 && next < bytes.endIndex && bytes[next] == 10 { next = bytes.index(after: next) }
            let lineBytes = bytes[offset..<end]
            let text = String(decoding: bytes[offset..<next], as: UTF8.self), marker: Marker?
            offset = next
            if let exact {
                switch String(decoding: lineBytes, as: UTF8.self) {
                case exact.start: marker = .start
                case exact.base: marker = .base
                case exact.middle where mode != 0: marker = .middle
                case exact.end: marker = .end
                default: marker = nil
                }
            } else if let first = lineBytes.first, let shape = Marker(rawValue: first) {
                let count = lineBytes.prefix { $0 == first }.count
                let rest = lineBytes.dropFirst(count)
                let delimiter = shape == .middle ? rest.isEmpty : rest.isEmpty || rest.first == 32
                if shape == .start && mode == 0 && (rest.first == 32 || rest.isEmpty && (count >= 3 || count == markerSize)) {
                    width = count; marker = .start
                } else if mode != 0 && count == width && delimiter {
                    marker = shape
                } else if mode == 0 && shape != .start && delimiter && (count >= 7 || count == markerSize) {
                    // A missing opening marker is still unresolved. Never
                    // treat the rest of that block as a saved resolution.
                    throw GitFailure.unmatchedConflict
                } else { marker = nil }
            } else { marker = nil }
            switch marker {
            case .start where mode == 0:
                sections.append(plain); plain = ""; line = number; mode = 1; hasAncestor = false
            case .base where mode == 1:
                mode = 2; hasAncestor = true
            case .middle where mode == 1 || mode == 2: mode = 3
            case .end where mode == 3:
                blocks.append(GitConflictBlock(line: line, current: current, ancestor: ancestor, incoming: incoming, hasAncestor: hasAncestor))
                guard blocks.count <= 512 else { throw GitFailure.outputLimit }
                current = ""; ancestor = ""; incoming = ""; mode = 0
            case nil:
                switch mode {
                case 1: current += text
                case 2: ancestor += text
                case 3: incoming += text
                default: plain += text
                }
            default: throw GitFailure.unmatchedConflict
            }
            number += 1
        }
        guard mode == 0 else { throw GitFailure.unmatchedConflict }
        sections.append(plain)
        return (sections, blocks)
    }
}
