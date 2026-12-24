import Darwin
import Foundation

public struct GitRepositoryIdentity: Sendable, Equatable {
    public let root: URL
    public let common: URL
    public let gitDir: URL
    private let locations: [FileOperationItem]

    init(root: URL, common: URL, gitDir: URL) throws {
        locations = try [root, common, gitDir].map { try FileOperationItem($0) }
        guard locations.allSatisfy(\.directory) else { throw GitFailure.stale }
        self.root = root; self.common = common; self.gitDir = gitDir
    }
}
public struct GitHead: Sendable, Equatable {
    public let branch: String?
    public let commit: String?
    public let shortCommit: String?
    public let tag: String?
    public let upstreamRemote: String?
    public let upstreamBranch: String?
}
public struct GitRemote: Sendable, Equatable {
    public let name: String
    public let canFetch: Bool
    public let canPush: Bool
}
public struct GitChange: Sendable, Equatable {
    public let path: String
    public let index: String
    public let worktree: String
    public let conflict: Bool
    fileprivate let indexObject: String?
    public var staged: Bool { !conflict && index != "." && index != "?" }
    public var untracked: Bool { index == "?" }
}
public struct GitReference: Sendable, Hashable {
    public enum Kind: String, Sendable { case branch, tag, commit }
    public let kind: Kind
    public let name: String
    public let object: String
    public let commit: String?
    public let remote: String?
    public let upstreamRemote: String?
    public let upstreamBranch: String?
    public var title: String { remote.map { "\($0)/\(name)" } ?? name }
}
public struct GitRemoteRefs: Sendable, Equatable {
    public let name: String
    public let refreshed: Date?
    public let error: String?
    public let references: [GitReference]
}
public struct GitCommit: Sendable, Equatable {
    public let id: String
    public let subject: String
    public var reference: GitReference {
        GitReference(kind: .commit, name: id, object: id, commit: id, remote: nil, upstreamRemote: nil, upstreamBranch: nil)
    }
}
public struct GitStatus: Sendable, Equatable {
    public let head: GitHead
    public let changes: [GitChange]
    public let references: [GitReference]
    public let remotes: [GitRemote]
    public let remoteRefs: [GitRemoteRefs]
    public let history: [GitCommit]
    public let operation: String?
}
public struct GitSyncTarget: Sendable {
    public enum Kind: String, Sendable { case pull, push }
    public let kind: Kind
    public let remote: String
    public let branch: String
    public let remoteBranch: String
    public let localCommit: String
    public let remoteCommit: String?
    fileprivate let address: String
}
public struct GitRemoteChoice: Sendable {
    public let branch: String
    public let suggested: String?
    public let references: [String]
}

public actor GitRepository {
    public nonisolated let identity: GitRepositoryIdentity
    let git: GitClient
    var running = false
    private var explicitTag: (String, String)?
    private var advertised: [String: GitRemoteRefs] = [:]
    private var externalFilters = Set<String>()

    public init(identity: GitRepositoryIdentity, git: GitClient) { self.identity = identity; self.git = git }

    func enter() async throws {
        guard !running else { throw GitFailure.busy }
        running = true
        do { try await verify() } catch { running = false; throw error }
    }
    func verify() async throws {
        guard try await git.probe(at: identity.root) == identity else { throw GitFailure.stale }
        // Repository-controlled configuration may not execute external
        // programs as a side effect of displaying status or changing files.
        let scope = try await raw(["config", "--local", "--no-includes", "--type=bool", "--get", "extensions.worktreeConfig"], limit: 8192)
        let worktreeConfig = try scope.checked([0, 1]).singleLine == "true"
        for scope in worktreeConfig ? ["--local", "--worktree"] : ["--local"] {
            let settings = try await output(["config", scope, "--no-includes", "--null", "--list"], limit: 1024 * 1024)
            for line in settings.text.split(separator: "\0") {
                let key = line.prefix { $0 != "\n" }.lowercased()
                let blocked = key.hasPrefix("include.") || key.hasPrefix("includeif.") || key.hasPrefix("filter.") ||
                    key.hasPrefix("credential.") || key.hasPrefix("url.") || key.hasPrefix("gpg.") || key == "core.sshcommand" ||
                    key == "diff.external" || key.hasPrefix("diff.") && (key.hasSuffix(".command") || key.hasSuffix(".textconv")) ||
                    key.hasPrefix("merge.") && key.hasSuffix(".driver") ||
                    key.hasPrefix("remote.") && (key.hasSuffix(".vcs") || key.hasSuffix(".promisor"))
                guard !blocked else { throw GitFailure.unsafeConfiguration }
            }
        }
        externalFilters = try await git.externalFilters(in: identity.root)
    }
    private func raw(_ arguments: [String], network: Bool = false, timeout: TimeInterval = 30, limit: Int = 16 * 1024 * 1024) async throws -> GitOutput {
        try await git.run(arguments, in: identity.root, network: network, timeout: timeout, limit: limit,
                          extraConfig: GitClient.filterOverrides(externalFilters))
    }
    @discardableResult func output(_ arguments: [String], network: Bool = false, timeout: TimeInterval = 30,
                                           limit: Int = 16 * 1024 * 1024) async throws -> GitOutput {
        try await raw(arguments, network: network, timeout: timeout, limit: limit).checked()
    }
    static func oid(_ id: String) -> Bool {
        (id.utf8.count == 40 || id.utf8.count == 64) && id.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }
    private static func fields(_ output: GitOutput) -> [String] {
        output.text.split(separator: "\n").map(String.init)
    }
    private static func trailingValue(_ value: String, prefix: String) -> String? {
        value.hasPrefix(prefix) ? String(value.dropFirst(prefix.count)) : nil
    }

    public func status() async throws -> GitStatus {
        try await enter(); defer { running = false }
        let refs = try await localReferences()
        let head = try await headState(refs)
        let remotes = try await remoteList()
        let remoteRefs = remotes.map { remote in
            advertised[remote.name] ?? GitRemoteRefs(name: remote.name, refreshed: nil, error: nil, references: [])
        }
        return GitStatus(head: head, changes: try await changes(), references: refs, remotes: remotes, remoteRefs: remoteRefs,
                         history: head.commit == nil ? [] : try await history(offset: 0, limit: 10), operation: operationInProgress())
    }
    private func headState(_ refs: [GitReference]? = nil) async throws -> GitHead {
        let symbol = try await raw(["symbolic-ref", "--quiet", "HEAD"], limit: 8192)
        let branch = symbol.status == 0 ? Self.trailingValue(symbol.singleLine, prefix: "refs/heads/") : nil
        let head = try await raw(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], limit: 8192)
        let id = head.status == 0 && Self.oid(head.singleLine) ? head.singleLine : nil
        let short = id == nil ? nil : try await output(["rev-parse", "--short=7", "HEAD"], limit: 8192).singleLine
        let tracking: GitReference?
        if let branch {
            let references: [GitReference]
            if let refs { references = refs } else { references = try await localReferences() }
            tracking = references.first { $0.kind == .branch && $0.remote == nil && $0.name == branch }
        } else { tracking = nil }
        var tag: String?
        if let chosen = explicitTag {
            if branch == nil && id == chosen.1 { tag = chosen.0 } else { explicitTag = nil }
        }
        return GitHead(branch: branch, commit: id, shortCommit: short, tag: tag, upstreamRemote: tracking?.upstreamRemote, upstreamBranch: tracking?.upstreamBranch)
    }
    private func localReferences() async throws -> [GitReference] {
        let format = "%(refname)%09%(objectname)%09%(objecttype)%09%(*objectname)%09%(*objecttype)%09%(symref)%09%(upstream:remotename)%09%(upstream:remoteref)"
        let result = try await output(["for-each-ref", "--format=\(format)", "refs/heads", "refs/remotes", "refs/tags"], limit: 4 * 1024 * 1024)
        return Self.fields(result).compactMap { line in
            let pieces = line.components(separatedBy: "\t")
            guard pieces.count == 8, Self.oid(pieces[1]), pieces[5].isEmpty else { return nil }
            let ref = pieces[0], object = pieces[1]
            let commit = pieces[2] == "commit" ? object : pieces[4] == "commit" && Self.oid(pieces[3]) ? pieces[3] : nil
            if let name = Self.trailingValue(ref, prefix: "refs/heads/") {
                return GitReference(kind: .branch, name: name, object: object, commit: commit, remote: nil,
                                    upstreamRemote: pieces[6].isEmpty ? nil : pieces[6], upstreamBranch: Self.trailingValue(pieces[7], prefix: "refs/heads/"))
            }
            if let name = Self.trailingValue(ref, prefix: "refs/tags/") {
                return GitReference(kind: .tag, name: name, object: object, commit: commit, remote: nil, upstreamRemote: nil, upstreamBranch: nil)
            }
            if let name = Self.trailingValue(ref, prefix: "refs/remotes/") {
                let parts = name.split(separator: "/", maxSplits: 1).map(String.init)
                if parts.count == 2 { return GitReference(kind: .branch, name: parts[1], object: object, commit: commit, remote: parts[0], upstreamRemote: nil, upstreamBranch: nil) }
            }
            return nil
        }
    }
    public func commits(offset: Int, limit: Int) async throws -> [GitCommit] {
        try await enter(); defer { running = false }
        guard try await headState().commit != nil else { return [] }
        return try await history(offset: offset, limit: limit)
    }
    private func history(offset: Int, limit: Int) async throws -> [GitCommit] {
        guard (0...50_000).contains(offset), (1...100).contains(limit) else { throw GitFailure.invalidReference }
        let result = try await output(["log", "-z", "--skip=\(offset)", "--max-count=\(limit)", "--format=%H%x09%s", "HEAD", "--"], limit: 2 * 1024 * 1024)
        return result.text.split(separator: "\0").compactMap { row in
            let parts = row.split(separator: "\t", maxSplits: 1, omittingEmptySubsequences: false)
            guard parts.count == 2, Self.oid(String(parts[0])) else { return nil }
            return GitCommit(id: String(parts[0]), subject: String(parts[1].prefix(8192)))
        }
    }

    private func remoteAddress(_ name: String, push: Bool = false) async throws -> GitAddress {
        guard !name.isEmpty, !name.hasPrefix("-"), name.utf8.count <= 256 else { throw GitFailure.invalidReference }
        let args = ["remote", "get-url"] + (push ? ["--push"] : []) + ["--all", "--", name]
        let lines = Self.fields(try await output(args, limit: 32 * 1024))
        guard lines.count == 1 else { throw GitFailure.unsafeConfiguration }
        do { return try GitAddress(lines[0]) } catch { throw GitFailure.unsafeConfiguration }
    }
    private func remoteList() async throws -> [GitRemote] {
        let names = Self.fields(try await output(["remote"], limit: 64 * 1024))
        var result: [GitRemote] = []
        for name in names.prefix(64) {
            let canFetch = (try? await remoteAddress(name)) != nil
            let canPush = (try? await remoteAddress(name, push: true)) != nil
            result.append(GitRemote(name: name, canFetch: canFetch, canPush: canPush))
        }
        return result
    }
    private func query(_ remote: String, address: GitAddress) async throws -> [GitReference] {
        let result = try await output(["ls-remote", "--heads", "--tags", "--", address.value], network: true, timeout: 45, limit: 4 * 1024 * 1024)
        let lines = Self.fields(result)
        let rows = lines.compactMap { line -> (String, String)? in
            let parts = line.split(separator: "\t", maxSplits: 1)
            guard parts.count == 2, Self.oid(String(parts[0])) else { return nil }
            return (String(parts[1]), String(parts[0]))
        }
        let peeled = Dictionary(rows.filter { $0.0.hasSuffix("^{}") }.map { (String($0.0.dropLast(3)), $0.1) }, uniquingKeysWith: { a, _ in a })
        return rows.compactMap { ref, object in
            if let name = Self.trailingValue(ref, prefix: "refs/heads/") {
                return GitReference(kind: .branch, name: name, object: object, commit: object, remote: remote, upstreamRemote: nil, upstreamBranch: nil)
            }
            if let name = Self.trailingValue(ref, prefix: "refs/tags/"), !name.hasSuffix("^{}") {
                return GitReference(kind: .tag, name: name, object: object, commit: peeled[ref] ?? object, remote: remote, upstreamRemote: nil, upstreamBranch: nil)
            }
            return nil
        }
    }
    public func updateRemotes(_ names: [String], fetch: Bool) async throws -> [String: String] {
        try await enter(); defer { running = false }
        var outcomes: [String: String] = [:]
        for name in names {
            try Task.checkCancellation()
            do {
                let address = try await remoteAddress(name)
                if fetch {
                    try await checkBranch("\(name)/markfine-probe", prefix: "refs/remotes/")
                    // Only remote-tracking refs move; a repository's
                    // configured refspec cannot overwrite local branches or tags.
                    try await verify()
                    try await output(["fetch", "--no-tags", "--no-prune", "--no-recurse-submodules", "--refmap=", "--", address.value,
                                      "+refs/heads/*:refs/remotes/\(name)/*"], network: true, timeout: 120)
                }
                let refs = try await query(name, address: address)
                advertised[name] = GitRemoteRefs(name: name, refreshed: Date(), error: nil, references: refs)
                outcomes[name] = ""
            } catch {
                try Task.checkCancellation()
                let text = GitClient.redacted(String(describing: error)), old = advertised[name]
                advertised[name] = GitRemoteRefs(name: name, refreshed: old?.refreshed, error: text, references: old?.references ?? [])
                outcomes[name] = text
            }
        }
        return outcomes
    }

    private func checkBranch(_ value: String, prefix: String = "refs/heads/") async throws {
        guard !value.isEmpty, value.utf8.count <= 1024, !value.hasPrefix("-") else { throw GitFailure.invalidReference }
        _ = try await output(["check-ref-format", prefix + value], limit: 8192)
    }
    private func resolve(_ ref: String, commit: Bool = false) async throws -> String {
        let hash = try await output(["rev-parse", "--verify", "--end-of-options", ref + (commit ? "^{commit}" : "")], limit: 8192).singleLine
        guard Self.oid(hash) else { throw GitFailure.invalidReference }
        return hash
    }
    /// Checking out a file with a blocked required filter can fail partway
    /// through a checkout. Check changed paths against both sets of attributes
    /// before touching the worktree; the per-command overrides remain a backstop.
    private func checkCheckoutFilters(_ commit: String, initialCheckout: Bool = false) async throws {
        guard !externalFilters.isEmpty else { return }
        let head = initialCheckout ? nil : try await headState().commit
        let changed: GitOutput
        if let head {
            changed = try await output(["diff", "--no-renames", "--no-ext-diff", "--no-textconv", "--name-only", "-z", head, commit, "--"], limit: 4 * 1024 * 1024)
        } else {
            changed = try await output(["ls-tree", "-r", "--name-only", "-z", commit], limit: 4 * 1024 * 1024)
        }
        var arguments: [String] = [], bytes = 0
        func check() async throws {
            for source in [[], ["--source=" + commit]] {
                let result = try await raw(["check-attr", "-z"] + source + ["filter", "--"] + arguments, limit: 2 * 1024 * 1024)
                let records = result.data.split(separator: 0, omittingEmptySubsequences: false)
                guard result.status == 0, records.count == arguments.count * 3 + 1 else { throw GitFailure.unsafeConfiguration }
                for index in stride(from: 2, to: records.count - 1, by: 3) {
                    let name = String(decoding: records[index], as: UTF8.self)
                    guard !externalFilters.contains(name) else { throw GitFailure.unsafeConfiguration }
                }
            }
        }
        for path in changed.data.split(separator: 0) {
            guard let value = String(bytes: path, encoding: .utf8) else { throw GitFailure.invalidReference }
            if !arguments.isEmpty && bytes + path.count > 64 * 1024 {
                try await check(); arguments.removeAll(keepingCapacity: true); bytes = 0
            }
            arguments.append(value); bytes += path.count + 1
        }
        if !arguments.isEmpty { try await check() }
    }
    func checkoutNewClone() async throws {
        try await enter(); defer { running = false }
        let root = try FileOperationItem(identity.root)
        guard try FileOperations.children(root) == [".git"] else { throw GitFailure.stale }
        guard let commit = try await headState().commit else { return }
        let paths = try await output(["ls-tree", "--name-only", "-z", commit], limit: 4 * 1024 * 1024)
        if paths.data.isEmpty { return }
        try await checkCheckoutFilters(commit, initialCheckout: true)
        try root.verify()
        try await output(["restore", "--source=\(commit)", "--staged", "--worktree", "--", "."], timeout: 120)
    }
    public func switchReference(_ ref: GitReference, name proposedName: String? = nil, confirmedDetached: Bool = false) async throws {
        guard ref.kind == .branch || confirmedDetached else { throw GitFailure.invalidReference }
        try await enter(); defer { running = false }
        guard operationInProgress() == nil else { throw GitFailure.busy }
        let prefix = ref.kind == .tag ? "refs/tags/" : "refs/heads/"
        if ref.kind != .commit { try await checkBranch(ref.name, prefix: prefix) }
        if ref.kind == .branch, let remote = ref.remote {
            let locals = try await localReferences().filter { $0.kind == .branch && $0.remote == nil }
            if let tracked = locals.first(where: { $0.upstreamRemote == remote && $0.upstreamBranch == ref.name }) {
                try await verify()
                guard let commit = tracked.commit else { throw GitFailure.stale }
                try await checkCheckoutFilters(commit)
                try await output(["switch", "--no-guess", "--", tracked.name], timeout: 60)
                return
            }
            let local = proposedName ?? ref.name
            try await checkBranch(local)
            guard !locals.contains(where: { $0.name == local }) else { throw GitFailure.invalidReference }
            let address = try await remoteAddress(remote)
            try await fetchReference(ref, from: address)
            let target = "refs/remotes/\(remote)/\(ref.name)"
            try await checkBranch("\(remote)/\(ref.name)", prefix: "refs/remotes/")
            // A remote-tracking value is app-independent; create/update only
            // that remote's tracking ref and then create a new local branch.
            try await verify()
            try await checkCheckoutFilters(ref.object)
            try await output(["update-ref", target, ref.object])
            try await output(["switch", "--track", "-c", local, "--", target], timeout: 60)
            return
        }
        var object = ref.object, commit: String
        if let remote = ref.remote {
            let address = try await remoteAddress(remote)
            try await fetchReference(ref, from: address)
            commit = try await resolve("FETCH_HEAD", commit: true)
        } else if ref.kind == .commit {
            guard Self.oid(object) else { throw GitFailure.invalidReference }
            commit = try await resolve(object, commit: true)
        } else {
            object = try await resolve(prefix + ref.name)
            guard object == ref.object else { throw GitFailure.stale }
            commit = try await resolve(prefix + ref.name, commit: true)
        }
        if let expected = ref.commit, commit != expected { throw GitFailure.stale }
        try await verify()
        try await checkCheckoutFilters(commit)
        if ref.kind == .branch { try await output(["switch", "--no-guess", "--", ref.name], timeout: 60) }
        else {
            try await output(["switch", "--detach", "--no-guess", "--", commit], timeout: 60)
            explicitTag = ref.kind == .tag ? (ref.title, commit) : nil
        }
    }
    private func fetchReference(_ ref: GitReference, from address: GitAddress) async throws {
        let fullName = (ref.kind == .tag ? "refs/tags/" : "refs/heads/") + ref.name
        let remote = try await output(["ls-remote", "--refs", "--", address.value, fullName], network: true, timeout: 45, limit: 128 * 1024)
        guard Self.fields(remote).contains("\(ref.object)\t\(fullName)") else { throw GitFailure.stale }
        try await verify()
        try await output(["fetch", "--no-tags", "--no-prune", "--no-recurse-submodules", "--refmap=", "--", address.value, fullName],
                         network: true, timeout: 120)
        guard try await resolve("FETCH_HEAD") == ref.object else { throw GitFailure.stale }
    }
    public func chooseRemote(_ remote: String, kind: GitSyncTarget.Kind) async throws -> GitRemoteChoice {
        try await enter(); defer { running = false }
        let head = try await headState(), address = try await remoteAddress(remote, push: kind == .push)
        guard let branch = head.branch, head.commit != nil, operationInProgress() == nil else { throw GitFailure.invalidReference }
        let refs = try await query(remote, address: address).filter { $0.kind == .branch }.map(\.name)
        let expected = head.upstreamRemote == remote ? head.upstreamBranch ?? branch : branch
        return GitRemoteChoice(branch: branch, suggested: refs.contains(expected) ? expected : nil, references: refs)
    }
    public func confirmRemote(_ remote: String, kind: GitSyncTarget.Kind, branch: String, remoteBranch: String) async throws -> GitSyncTarget {
        try await enter(); defer { running = false }
        let head = try await headState(), address = try await remoteAddress(remote, push: kind == .push)
        guard let commit = head.commit, head.branch == branch, operationInProgress() == nil else { throw GitFailure.stale }
        try await checkBranch(remoteBranch)
        let reference = try await remoteBranchID(remoteBranch, address: address)
        if kind == .pull && reference == nil { throw GitFailure.invalidReference }
        return GitSyncTarget(kind: kind, remote: remote, branch: branch, remoteBranch: remoteBranch, localCommit: commit,
                             remoteCommit: reference, address: address.value)
    }
    private func remoteBranchID(_ branch: String, address: GitAddress) async throws -> String? {
        let name = "refs/heads/" + branch
        let output = try await self.output(["ls-remote", "--refs", "--", address.value, name], network: true, timeout: 45, limit: 128 * 1024)
        return Self.fields(output).compactMap { item -> String? in
            let parts = item.components(separatedBy: "\t")
            guard parts.count == 2, parts[1] == name, Self.oid(parts[0]) else { return nil }
            return parts[0]
        }.first
    }
    public func synchronize(_ plan: GitSyncTarget) async throws {
        try await enter(); defer { running = false }
        let head = try await headState(), address = try await remoteAddress(plan.remote, push: plan.kind == .push)
        guard head.branch == plan.branch, head.commit == plan.localCommit, plan.address == address.value,
              operationInProgress() == nil, try await remoteBranchID(plan.remoteBranch, address: address) == plan.remoteCommit else { throw GitFailure.stale }
        let target = "refs/heads/" + plan.remoteBranch
        try await verify()
        if plan.kind == .push {
            try await output(["push", "--no-follow-tags", "--no-verify", "--", address.value, "\(plan.localCommit):\(target)"], network: true, timeout: 180)
        } else {
            try await output(["fetch", "--no-tags", "--no-prune", "--no-recurse-submodules", "--refmap=", "--", address.value, target], network: true, timeout: 120)
            guard let remoteCommit = plan.remoteCommit, try await resolve("FETCH_HEAD", commit: true) == remoteCommit else { throw GitFailure.stale }
            try await verify()
            let current = try await headState()
            guard current.branch == plan.branch, current.commit == plan.localCommit else { throw GitFailure.stale }
            try await checkCheckoutFilters(remoteCommit)
            let fastForwardOnly = try await git.hasExternalMergeDriver(in: identity.root)
            if fastForwardOnly {
                let ahead = try await raw(["merge-base", "--is-ancestor", plan.localCommit, remoteCommit], limit: 8192)
                let behind = try await raw(["merge-base", "--is-ancestor", remoteCommit, plan.localCommit], limit: 8192)
                guard ahead.status == 0 || behind.status == 0 else { throw GitFailure.unsafeConfiguration }
            }
            try await output(["merge", "--no-edit", "--no-autostash"] + (fastForwardOnly ? ["--ff-only"] : []) + ["--", remoteCommit], timeout: 120)
        }
    }

    private func changes() async throws -> [GitChange] {
        let result = try await output(["status", "--porcelain=v2", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=all"],
                                      limit: 8 * 1024 * 1024)
        return try result.data.split(separator: 0).map { data in
            guard let row = String(bytes: data, encoding: .utf8), let code = row.first else { throw GitFailure.invalidReference }
            if code == "?" { return GitChange(path: String(row.dropFirst(2)), index: "?", worktree: "?", conflict: false, indexObject: nil) }
            let count = code == "1" ? 8 : code == "u" ? 10 : 0
            guard count > 0 else { throw GitFailure.invalidReference }
            let parts = row.split(separator: " ", maxSplits: count, omittingEmptySubsequences: false)
            guard parts.count == count + 1, parts[1].count == 2 else { throw GitFailure.invalidReference }
            return GitChange(path: String(parts[count]), index: String(parts[1].prefix(1)), worktree: String(parts[1].suffix(1)),
                             conflict: code == "u", indexObject: code == "1" ? String(parts[7]) : nil)
        }
    }
    public func setStaged(_ selected: [GitChange], staged: Bool) async throws {
        try await enter(); defer { running = false }
        let current = try await changes()
        guard !selected.isEmpty, selected.count <= 512, selected.allSatisfy({ !($0.conflict) && (staged || $0.staged) && current.contains($0) }) else { throw GitFailure.stale }
        let paths = try selected.map { change -> String in try Self.checkedPath(change.path); return change.path }
        try await verify()
        if staged { try await output(["add", "--"] + paths, timeout: 60) }
        else if try await headState().commit != nil { try await output(["restore", "--staged", "--"] + paths, timeout: 60) }
        else { try await output(["update-index", "--force-remove", "--"] + paths, timeout: 60) } // Index only, for an unborn branch.
    }
    public func commit(_ message: String, staged expected: [GitChange], head expectedHead: String?) async throws {
        let message = message.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !message.isEmpty, message.utf8.count <= 64 * 1024, !message.contains("\0") else { throw GitFailure.invalidReference }
        try await enter(); defer { running = false }
        let current = try await changes(), head = try await headState()
        let merging = operationInProgress() == "merge"
        guard !current.contains(where: \.conflict), current.filter(\.staged) == expected,
              !expected.isEmpty || merging, head.commit == expectedHead else { throw GitFailure.stale }
        try await verify()
        try await output(["commit", "--no-verify", "-m", message], timeout: 120)
    }
    public func diff(_ change: GitChange, staged: Bool) async throws -> String {
        try await enter(); defer { running = false }
        try Self.checkedPath(change.path)
        guard try await changes().contains(change) else { throw GitFailure.stale }
        if change.untracked {
            let (directory, url) = try worktreeFile(change.path)
            guard let file = try ReadFile(directory: directory, name: url.lastPathComponent, allowMissing: true) else { throw GitFailure.stale }
            guard file.data.count <= 512 * 1024 else { throw GitFailure.outputLimit }
            guard let (text, _) = try? TextFileEncoding.decode(file.data) else { throw GitFailure.binaryConflict }
            return text.components(separatedBy: .newlines).map { "+" + $0 }.joined(separator: "\n")
        }
        var args = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"]
        if staged { args.append("--cached") }
        if change.conflict { args.append("--cc") }
        return try await output(args + ["--", change.path], limit: 512 * 1024).text
    }
    private func operationInProgress() -> String? {
        let files = FileManager.default
        if ["rebase-merge", "rebase-apply"].contains(where: { files.fileExists(atPath: identity.gitDir.appendingPathComponent($0).path) }) { return "rebase" }
        if files.fileExists(atPath: identity.gitDir.appendingPathComponent("MERGE_HEAD").path) { return "merge" }
        return nil
    }
    public func abort(_ operation: String) async throws {
        try await enter(); defer { running = false }
        guard ["merge", "rebase"].contains(operation), operationInProgress() == operation else { throw GitFailure.stale }
        try await output([operation, "--abort"], timeout: 120)
    }
    static func checkedPath(_ path: String) throws {
        guard path.utf8.count <= 4096, !path.isEmpty, !path.contains("\0"),
              path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." && $0.lowercased() != ".git" }) else { throw GitFailure.invalidReference }
    }
    func worktreeFile(_ path: String) throws -> (PinnedDirectory, URL) {
        try Self.checkedPath(path)
        let root = try PinnedDirectory(identity.root)
        var directory = root
        let parts = path.split(separator: "/")
        for part in parts.dropLast() {
            let next = directory.url.appendingPathComponent(String(part), isDirectory: true)
            // Check each parent, rejecting symlink components before file I/O.
            var info = stat()
            guard fstatat(directory.fd.value, String(part), &info, AT_SYMLINK_NOFOLLOW) == 0,
                  info.st_mode & S_IFMT == S_IFDIR else { throw GitFailure.stale }
            let pinned = try PinnedDirectory(next)
            guard pinned.identity == FileIdentity(info) else { throw GitFailure.stale }
            directory = pinned
        }
        try root.verifyLocation(); try directory.verifyLocation()
        return (directory, directory.url.appendingPathComponent(String(parts.last!)))
    }
}
