import Foundation

public struct GitRepositoryIdentity: Sendable, Equatable {
    public let worktree: URL
    public let root: URL
    public let common: URL
    public let gitDir: URL
    public let fingerprint: String
    public init(worktree: URL, root: URL, common: URL, gitDir: URL) {
        self.worktree = worktree; self.root = root; self.common = common; self.gitDir = gitDir
        fingerprint = "\(root.path)\0\(common.path)\0\(gitDir.path)"
    }
}
public struct GitHeadState: Sendable {
    public let branch: String?
    public let tag: String?
    public let commit: String?
    public let detached: Bool
}
public struct GitRemote: Sendable { public let name: String; public let url: String }
public struct GitChange: Sendable {
    public let path: String
    public let status: String
    public let staged: Bool
    public let conflict: Bool
}
public struct GitReference: Sendable {
    public let name: String
    public let kind: String
    public let commit: String?
    public let remote: String?
    public let local: Bool
}
public struct GitCommit: Sendable {
    public let id: String
    public let subject: String
}
public struct GitStatus: Sendable {
    public let identity: GitRepositoryIdentity
    public let head: GitHeadState
    public let changes: [GitChange]
    public let remotes: [GitRemote]
    public let empty: Bool
}
public struct GitConflictFile: Sendable {
    public let path: String
    public let binary: Bool
}

public actor GitRepository {
    public let identity: GitRepositoryIdentity
    private let git: GitClient
    private var running = false
    private var generation = UUID().uuidString
    public init(identity: GitRepositoryIdentity, git: GitClient) { self.identity = identity; self.git = git }
    private func enter() throws { guard !running else { throw GitFailure.busy }; running = true }
    private func leave() { running = false; generation = UUID().uuidString }
    private func output(_ arguments: [String], network: Bool = false, timeout: TimeInterval = 30, limit: Int = 16 * 1024 * 1024) async throws -> GitOutput {
        try await git.run(arguments, in: identity.worktree, network: network, timeout: timeout, limit: limit).checked()
    }
    private func line(_ output: GitOutput) -> [String] { output.text.split(whereSeparator: \.isNewline).map(String.init) }
    public func currentGeneration() -> String { generation }
    public func status() async throws -> GitStatus {
        let head = try await headState()
        let raw = try await output(["status", "--porcelain=v2", "-z", "--untracked-files=all"], limit: 32 * 1024 * 1024)
        let changes = parseStatus(raw.data)
        let remoteOutput = try await output(["remote", "-v"], limit: 256 * 1024)
        var remotes: [GitRemote] = []; var seen = Set<String>()
        for item in line(remoteOutput) {
            let parts = item.split(separator: "\t")
            if parts.count >= 2, let name = parts.first.map(String.init), let value = parts[1].split(separator: "\t").first.map(String.init), seen.insert(name).inserted {
                remotes.append(GitRemote(name: name, url: value))
            }
        }
        return GitStatus(identity: identity, head: head, changes: changes, remotes: remotes, empty: head.commit == nil)
    }
    public func headState() async throws -> GitHeadState {
        let branch = try? await output(["symbolic-ref", "--quiet", "--short", "HEAD"], limit: 4096).checked().text.trimmingCharacters(in: .whitespacesAndNewlines)
        let commit = try? await output(["rev-parse", "--verify", "--short=12", "HEAD"], limit: 4096).checked().text.trimmingCharacters(in: .whitespacesAndNewlines)
        let tag = branch == nil ? try? await output(["describe", "--tags", "--exact-match", "HEAD"], limit: 4096).checked().text.trimmingCharacters(in: .whitespacesAndNewlines) : nil
        return GitHeadState(branch: branch?.isEmpty == true ? nil : branch, tag: tag?.isEmpty == true ? nil : tag,
                            commit: commit?.isEmpty == true ? nil : commit, detached: branch == nil)
    }
    public func references(remoteResults: [GitRemote] = []) async throws -> [GitReference] {
        let output = try await self.output(["for-each-ref", "--format=%(refname)\t%(objectname)\t%(symref)", "refs/heads", "refs/remotes", "refs/tags"], limit: 4 * 1024 * 1024)
        return line(output).compactMap { row in
            let p = row.split(separator: "\t", omittingEmptySubsequences: false)
            guard p.count >= 2 else { return nil }
            let ref = String(p[0]), commit = String(p[1])
            if ref.hasPrefix("refs/heads/") { return GitReference(name: String(ref.dropFirst(11)), kind: "branch", commit: commit, remote: nil, local: true) }
            if ref.hasPrefix("refs/remotes/") {
                let value = String(ref.dropFirst(13)), pieces = value.split(separator: "/", maxSplits: 1).map(String.init)
                guard pieces.count == 2, pieces[0] != "HEAD" else { return nil }
                return GitReference(name: value, kind: "branch", commit: commit, remote: pieces[0], local: false)
            }
            if ref.hasPrefix("refs/tags/") { return GitReference(name: String(ref.dropFirst(10)), kind: "tag", commit: commit, remote: nil, local: true) }
            return nil
        }
    }
    public func history(limit: Int = 10) async throws -> [GitCommit] {
        guard (0...100).contains(limit) else { throw GitFailure.invalidReference }
        let raw: GitOutput
        do { raw = try await output(["log", "-n", "\(limit)", "--format=%H\t%s"], limit: 2 * 1024 * 1024) }
        catch GitFailure.command { return [] }
        return line(raw).compactMap {
            let parts = $0.split(separator: "\t", maxSplits: 1).map(String.init)
            return parts.count == 2 ? GitCommit(id: parts[0], subject: parts[1]) : nil
        }
    }
    public func switchReference(_ reference: String, kind: String, expectedCommit: String, allowDetached: Bool = false) async throws {
        guard !reference.isEmpty, !reference.contains(".."), !reference.contains("\0"), ["branch", "tag", "commit"].contains(kind) else { throw GitFailure.invalidReference }
        try enter(); defer { leave() }
        let actual = try await output(["rev-parse", "--verify", "\(reference)^{commit}"], limit: 4096).text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard actual == expectedCommit || actual.hasPrefix(expectedCommit) || expectedCommit.hasPrefix(actual) else { throw GitFailure.stale }
        if kind == "branch" {
            _ = try await output(["switch", "--no-guess", reference], timeout: 60)
        } else {
            guard allowDetached else { throw GitFailure.invalidReference }
            _ = try await output(["switch", "--detach", "--no-guess", actual], timeout: 60)
        }
    }
    public func fetch(remote: String?, all: Bool = false) async throws -> [String: String] {
        try enter(); defer { leave() }
        let remotes = try await self.remotes()
        guard all || remote != nil && remotes.contains(where: { $0.name == remote }) else { throw GitFailure.invalidReference }
        var result: [String: String] = [:]
        for value in all ? remotes : remotes.filter({ $0.name == remote }) {
            do { _ = try await output(["fetch", "--no-prune", value.name], network: true, timeout: 120); result[value.name] = "success" }
            catch { result[value.name] = GitClient.redacted(String(describing: error)) }
        }
        return result
    }
    public func pull(remote: String, expectedBranch: String) async throws {
        try enter(); defer { leave() }
        let head = try await headState()
        guard head.branch == expectedBranch, !head.detached else { throw GitFailure.stale }
        let remotes = try await self.remotes(); guard remotes.contains(where: { $0.name == remote }) else { throw GitFailure.invalidReference }
        _ = try await output(["pull", "--no-rebase", "--no-edit", remote, expectedBranch], network: true, timeout: 180)
    }
    public func push(remote: String, branch: String, expectedCommit: String) async throws {
        try enter(); defer { leave() }
        let head = try await headState()
        guard head.branch == branch, !head.detached, head.commit == nil || head.commit!.hasPrefix(expectedCommit) || expectedCommit.hasPrefix(head.commit!) else { throw GitFailure.stale }
        let remotes = try await self.remotes(); guard remotes.contains(where: { $0.name == remote }) else { throw GitFailure.invalidReference }
        _ = try await output(["push", remote, "\(branch):\(branch)"], network: true, timeout: 180)
    }
    public func remotes() async throws -> [GitRemote] {
        let output = try await self.output(["remote"], limit: 64 * 1024)
        return line(output).filter { !$0.isEmpty }.map { GitRemote(name: $0, url: "") }
    }
    public func stage(_ paths: [String], expectedGeneration: String) async throws {
        try enter(); defer { leave() }; guard generation == expectedGeneration, !paths.isEmpty else { throw GitFailure.stale }
        try safePaths(paths); _ = try await output(["add", "--"] + paths, timeout: 60)
    }
    public func unstage(_ paths: [String], expectedGeneration: String) async throws {
        try enter(); defer { leave() }; guard generation == expectedGeneration, !paths.isEmpty else { throw GitFailure.stale }
        try safePaths(paths); _ = try await output(["reset", "--"] + paths, timeout: 60)
    }
    public func commit(message: String, expectedGeneration: String) async throws {
        guard !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, message.utf8.count <= 100_000 else { throw GitFailure.invalidReference }
        try enter(); defer { leave() }; guard generation == expectedGeneration else { throw GitFailure.stale }
        _ = try await output(["commit", "--no-verify", "-m", message], timeout: 120)
    }
    public func diff(path: String?, cached: Bool = false) async throws -> String {
        if let path { try safePaths([path]) }
        return try await output(cached ? ["diff", "--cached", "--", path ?? "."] : ["diff", "--", path ?? "."], limit: 16 * 1024 * 1024).text
    }
    public func conflicts() async throws -> [GitConflictFile] {
        let output = try await self.output(["diff", "--name-status", "--diff-filter=U"], limit: 2 * 1024 * 1024)
        return line(output).compactMap { row in
            let parts = row.split(separator: "\t", maxSplits: 1).map(String.init)
            guard parts.count == 2 else { return nil }
            return GitConflictFile(path: parts[1], binary: parts[0].contains("U") && !TextDocument.isKnownText(URL(fileURLWithPath: parts[1])))
        }
    }
    public func abortMergeOrRebase() async throws {
        try enter(); defer { leave() }
        if FileManager.default.fileExists(atPath: identity.gitDir.appendingPathComponent("rebase-merge").path) ||
            FileManager.default.fileExists(atPath: identity.gitDir.appendingPathComponent("rebase-apply").path) {
            _ = try await output(["rebase", "--abort"], timeout: 120)
        } else if FileManager.default.fileExists(atPath: identity.gitDir.appendingPathComponent("MERGE_HEAD").path) {
            _ = try await output(["merge", "--abort"], timeout: 120)
        } else { throw GitFailure.invalidReference }
    }
    private func safePaths(_ paths: [String]) throws {
        guard paths.allSatisfy({ !$0.isEmpty && !$0.hasPrefix("/") && !$0.split(separator: "/").contains(where: { $0 == "." || $0 == ".." }) && !$0.contains("\0") }) else { throw GitFailure.invalidReference }
    }
    private func parseStatus(_ data: Data) -> [GitChange] {
        var output: [GitChange] = []
        for record in data.split(separator: 0).map({ String(decoding: $0, as: UTF8.self) }) {
            if record.hasPrefix("1 ") {
                    let p = record.split(separator: " ")
                    if p.count >= 9 { let xy = String(p[1]), path = p.dropFirst(8).joined(separator: " "); output.append(GitChange(path: path, status: xy, staged: xy.first != ".", conflict: false)) }
            } else if record.hasPrefix("u ") {
                let p = record.split(separator: " "); if let path = p.last { output.append(GitChange(path: String(path), status: "UU", staged: false, conflict: true)) }
            } else if record.hasPrefix("? ") {
                output.append(GitChange(path: String(record.dropFirst(2)), status: "??", staged: false, conflict: false))
            }
        }
        return output
    }
}
