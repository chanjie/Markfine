import AppKit
import MarkfineCore

@MainActor
protocol GitWindowHost: AnyObject {
    var gitWindow: NSWindow? { get }
    var gitScratch: URL? { get }
    func sendGit(_ fields: [String: Any])
    func openClonedFolder(_ url: URL) async throws
    func lockGitDocuments(_ root: URL, paths: Set<String>?, operation: String) async throws
    func unlockGitDocuments(_ operation: String)
}

@MainActor
final class GitController {
    private final class Context {
        let id = UUID().uuidString
        let start: URL?
        var uninitializedFolder: FileOperationItem?
        var document: URL?
        var repository: GitRepository?
        var status: GitStatus?
        var state: String
        var error: String?
        var snapshotID = UUID().uuidString
        var files: [String: GitChange] = [:]
        var refs: [String: GitReference] = [:]
        var remotes: [String: GitRemote] = [:]
        var drafts: [String: GitConflictDraft] = [:]
        var syncChoices: [String: (remote: String, kind: GitSyncTarget.Kind, branch: String)] = [:]
        var syncPlans: [String: GitSyncTarget] = [:]
        init(start: URL?, document: URL?) { self.start = start; self.document = document; state = start == nil ? "none" : "probing" }
    }
    private struct ClonePlan { let contextID: String; let address: GitAddress; let destination: FileOperationItem; let name: String }
    private struct FileKey: Hashable {
        let path: Data
        let untracked: Bool
        init(_ file: GitChange) { path = Data(file.path.utf8); untracked = file.untracked }
    }
    private weak var host: (any GitWindowHost)?
    private let settings: ApplicationSettings
    private let defaults: UserDefaults
    private let documentsFolder: URL?
    private let monitor = GitChangeMonitor()
    private let executableKey = "git.clientPath"
    private var active = Context(start: nil, document: nil)
    private var retained: Context?
    private var job: (id: String, context: Context, task: Task<Void, Never>)?
    private var probeTask: Task<Void, Never>?
    private var dirtyProbe = false
    private var parentChoices: [String: FileOperationItem] = [:]
    private var clonePlans: [String: ClonePlan] = [:]
    private var clones: [String: FileOperationItem] = [:]
    private var requests = Set<String>()

    init(host: any GitWindowHost, settings: ApplicationSettings, defaults: UserDefaults = .standard,
         documentsFolder: URL? = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first) {
        self.host = host; self.settings = settings; self.defaults = defaults; self.documentsFolder = documentsFolder
        monitor.changed = { [weak self] in self?.refresh() }
    }
    var busy: Bool { job != nil }
    private func client() throws -> GitClient { try GitClient.detected(custom: defaults.string(forKey: executableKey)) }

    func context(start: URL?, document: URL?) {
        let same = active.start == start
        if same {
            if active.document != document { active.document = document; publish(active) }
            return
        }
        probeTask?.cancel(); probeTask = nil; dirtyProbe = false
        active = Context(start: start, document: document)
        parentChoices.removeAll(); clonePlans.removeAll()
        publish(active)
        if start == nil { refreshMonitor() } else { refresh() }
    }
    func initialize() { publish(active); refresh() }
    func refresh() {
        guard active.start != nil else { return }
        if job != nil || probeTask != nil { dirtyProbe = true; return }
        let context = active
        probeTask = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.inspect(context)
            if self.active === context {
                self.probeTask = nil
                if self.dirtyProbe { self.dirtyProbe = false; self.refresh() }
            }
        }
    }
    func stop() { probeTask?.cancel(); monitor.stop() }
    private func refreshMonitor() {
        if let repo = active.repository, active.state == "ready" {
            monitor.watch([repo.identity.root, repo.identity.gitDir, repo.identity.common])
        } else if let start = active.start { monitor.watch([start]) }
        else { monitor.stop() }
    }

    private func inspect(_ context: Context) async {
        guard active === context || retained === context || job?.context === context else { return }
        guard let start = context.start else { publish(context); return }
        do {
            let client = try client()
            if context.repository == nil { try await client.verify() }
            let startItem = try FileOperationItem(start)
            let identity = try await client.probe(at: start)
            try startItem.verify()
            try Task.checkCancellation()
            guard active === context || retained === context || job?.context === context else { return }
            if let identity {
                if let previous = context.repository, previous.identity != identity {
                    if active === context {
                        let replacement = Context(start: start, document: context.document)
                        active = replacement; probeTask = nil; publish(replacement); refresh()
                    }
                    throw GitFailure.stale
                }
                let repository = context.repository ?? GitRepository(identity: identity, git: client)
                let status = try await repository.status()
                try Task.checkCancellation()
                if context.state == "ready", context.status == status { refreshMonitor(); return }
                refreshIDs(context, status: status)
                context.repository = repository; context.status = status; context.state = "ready"; context.error = nil
                context.uninitializedFolder = nil
            } else {
                if context.repository != nil { clearTargets(context) }
                context.state = "uninitialized"; context.error = nil; context.repository = nil; context.status = nil
                context.uninitializedFolder = startItem
            }
        } catch is CancellationError { return }
        catch GitFailure.cancelled { return }
        catch GitFailure.busy { dirtyProbe = true; return }
        catch {
            if case GitFailure.unavailable = error { context.state = "missing" } else { context.state = "error" }
            context.error = describe(error)
            context.status = nil
        }
        publish(context)
        if active === context { refreshMonitor() }
    }
    private func clearTargets(_ context: Context) {
        context.files.removeAll(); context.refs.removeAll(); context.remotes.removeAll()
        context.drafts.removeAll(); context.syncChoices.removeAll(); context.syncPlans.removeAll()
    }
    private func refreshIDs(_ context: Context, status: GitStatus) {
        if context.status?.head != status.head || context.status?.operation != status.operation ||
            context.status?.changes.filter(\.staged) != status.changes.filter(\.staged) ||
            context.status?.changes.contains(where: \.conflict) != status.changes.contains(where: \.conflict) {
            context.snapshotID = UUID().uuidString
        }
        let history = context.status?.head.commit == status.head.commit ? context.refs.filter { $0.value.kind == .commit } : [:]
        let referenceIDs = Dictionary(context.refs.map { ($0.value, $0.key) }, uniquingKeysWith: { first, _ in first })
        let cached = status.remoteRefs.flatMap(\.references)
        let queried = Set(status.remoteRefs.filter { $0.refreshed != nil }.map(\.name))
        let all = status.references.filter { $0.remote.map { !queried.contains($0) } ?? true } + cached + status.history.map(\.reference)
        var updated = history
        for ref in all {
            let existing = referenceIDs[ref]
            updated[existing ?? UUID().uuidString] = ref
        }
        context.refs = updated
        let fileIDs = Dictionary(context.files.map { (FileKey($0.value), $0.key) }, uniquingKeysWith: { first, _ in first })
        var seen = Set<FileKey>()
        context.files = Dictionary(uniqueKeysWithValues: status.changes.prefix(4096).compactMap { file -> (String, GitChange)? in
            let key = FileKey(file)
            return seen.insert(key).inserted ? (fileIDs[key] ?? UUID().uuidString, file) : nil
        })
        let remoteIDs = Dictionary(uniqueKeysWithValues: context.remotes.map { ($0.value.name, $0.key) })
        context.remotes = Dictionary(uniqueKeysWithValues: status.remotes.map { (remoteIDs[$0.name] ?? UUID().uuidString, $0) })
    }
    private func publish(_ context: Context) {
        let current = context === active
        guard current || context === retained || job?.context === context else { return }
        var reply: [String: Any] = ["kind": "gitState", "contextID": context.id, "current": current, "state": context.state,
            "start": context.start?.path ?? "", "error": context.error ?? "", "documents": documentsFolder?.path ?? ""]
        if let status = context.status, let identity = context.repository?.identity, context.state == "ready" {
            let doc = context.document?.path
            let prefix = identity.root.path == "/" ? "/" : identity.root.path + "/"
            let local = context.refs.filter { _, ref in ref.kind != .commit && ref.remote == nil }
            func reference(_ id: String, _ ref: GitReference) -> [String: Any] {
                ["id": id, "name": ref.name, "type": ref.kind.rawValue, "commit": ref.commit ?? "", "remote": ref.remote ?? "",
                 "upstreamRemote": ref.upstreamRemote ?? "", "upstreamBranch": ref.upstreamBranch ?? "",
                 "current": ref.remote == nil && (ref.kind == .branch && ref.name == status.head.branch || ref.kind == .tag && ref.name == status.head.tag)]
            }
            reply.merge(["snapshotID": context.snapshotID, "root": identity.root.path, "name": identity.root.lastPathComponent,
                "outside": doc.map { !$0.hasPrefix(prefix) } ?? false, "branch": status.head.branch ?? "", "tag": status.head.tag ?? "",
                "commit": status.head.commit ?? "", "shortCommit": status.head.shortCommit ?? "", "operation": status.operation ?? "",
                "changesTruncated": status.changes.count > context.files.count,
                "upstreamRemote": status.head.upstreamRemote ?? "", "upstreamBranch": status.head.upstreamBranch ?? "",
                "changes": context.files.sorted(by: { $0.value.path.localizedStandardCompare($1.value.path) == .orderedAscending }).map { id, file in
                    ["id": id, "path": file.path, "index": file.index, "worktree": file.worktree, "conflict": file.conflict]
                },
                "references": local.sorted(by: { $0.value.name < $1.value.name }).map(reference),
                "history": historyRows(status.history, context: context),
                "remotes": context.remotes.sorted(by: { $0.value.name < $1.value.name }).map { id, remote in
                    let cache = status.remoteRefs.first { $0.name == remote.name }
                    let byName = context.refs.filter { $0.value.remote == remote.name }
                    return ["id": id, "name": remote.name, "canFetch": remote.canFetch, "canPush": remote.canPush,
                            "refreshed": (cache?.refreshed?.timeIntervalSince1970 ?? 0) * 1000, "error": cache?.error ?? "",
                            "references": byName.sorted(by: { $0.value.name < $1.value.name }).map(reference)] as [String: Any]
                }
            ], uniquingKeysWith: { _, new in new })
        }
        host?.sendGit(reply)
    }
    private func historyRows(_ commits: [GitCommit], context: Context) -> [[String: String]] {
        let existing = Dictionary(context.refs.filter { $0.value.kind == .commit }.map { ($0.value.object, $0.key) }, uniquingKeysWith: { first, _ in first })
        return commits.map { commit in
            let id = existing[commit.id] ?? UUID().uuidString
            context.refs[id] = commit.reference
            return ["id": id, "commit": commit.id, "subject": commit.subject]
        }
    }
    private func context(for id: String) -> Context? { active.id == id ? active : retained?.id == id ? retained : nil }
    func retain(_ id: String, keep: Bool) {
        if keep, let context = context(for: id) { retained = context }
        else if retained?.id == id { retained = nil }
    }
    func cancel(_ id: String) { if job?.id == id { job?.task.cancel() } }

    func handle(_ command: [String: Any]) {
        let request = command["requestID"] as! String, id = command["contextID"] as! String, action = command["action"] as! String
        guard let context = context(for: id), requests.insert(request).inserted else { sendReceipt(request, error: GitFailure.stale); return }
        if requests.count > 2048 { requests = [request] }
        if action == "clonePreview" {
            do { sendReceipt(request, fields: try previewClone(command, context: context)) }
            catch { sendReceipt(request, error: error) }
            return
        }
        guard job == nil else { sendReceipt(request, error: GitFailure.busy); return }
        let reload = ["clone", "init", "refs", "fetch", "switch", "stage", "unstage", "commit", "sync", "writeConflict", "abort"].contains(action)
        let previous = probeTask
        if action != "history" && action != "diff" && action != "reveal" {
            host?.sendGit(["kind": "gitProgress", "requestID": request, "contextID": id, "action": action])
        }
        job = (request, context, Task { @MainActor [weak self] in
            guard let self else { return }
            await previous?.value
            let result: Result<[String: Any], Error>
            do {
                try Task.checkCancellation()
                guard self.context(for: id) === context else { throw GitFailure.stale }
                result = .success(try await self.execute(command, context: context))
            } catch { result = .failure(error) }
            if reload && !Task.isCancelled {
                await self.inspect(context)
                if self.active !== context { self.dirtyProbe = true }
            }
            self.job = nil
            switch result {
            case .success(let fields): self.sendReceipt(request, fields: fields)
            case .failure(let error): self.sendReceipt(request, error: error)
            }
            if self.dirtyProbe { self.dirtyProbe = false; self.refresh() }
        })
    }
    private func sendReceipt(_ request: String, fields: [String: Any] = [:], error: Error? = nil) {
        var reply: [String: Any] = ["kind": "gitReceipt", "requestID": request, "ok": error == nil]
        if let error { reply["error"] = describe(error) }
        reply.merge(fields, uniquingKeysWith: { first, _ in first }); host?.sendGit(reply)
    }

    private func previewClone(_ command: [String: Any], context: Context) throws -> [String: Any] {
        guard context === active || retained === context else { throw GitFailure.stale }
        let address = try GitAddress(command["address"] as! String)
        let parentID = command["parentID"] as! String, explicit = parentChoices[parentID]
        guard parentID.isEmpty || explicit != nil, let parent = explicit?.url ?? documentsFolder else { throw GitFailure.stale }
        let directory = try explicit ?? FileOperationItem(parent.standardizedFileURL.resolvingSymlinksInPath())
        guard directory.directory else { throw GitFailure.stale }
        let input = command["name"] as! String, name = input.isEmpty ? address.name : input
        guard GitAddress.validName(name) else { throw GitFailure.invalidAddress }
        let plan = UUID().uuidString
        clonePlans = [plan: ClonePlan(contextID: context.id, address: address, destination: directory, name: name)]
        return ["planID": plan, "path": directory.url.appendingPathComponent(name).path, "name": name]
    }
    private func chooseLocation(folder: Bool) async throws -> URL {
        guard let window = host?.gitWindow, window.attachedSheet == nil, NSApp.modalWindow == nil else { throw GitFailure.cancelled }
        let panel = NSOpenPanel(); panel.canChooseDirectories = folder; panel.canChooseFiles = !folder; panel.allowsMultipleSelection = false
        panel.prompt = settings.text("选择", "Choose")
        panel.title = folder ? settings.text("选择克隆目标的父目录", "Choose Clone Destination Folder") : settings.text("选择 Git 可执行文件", "Choose a Git Executable")
        let response: NSApplication.ModalResponse = await withCheckedContinuation { continuation in
            panel.beginSheetModal(for: window) { continuation.resume(returning: $0) }
        }
        guard response == .OK, let url = panel.url else { throw GitFailure.cancelled }
        return url.standardizedFileURL.resolvingSymlinksInPath()
    }
    private func execute(_ command: [String: Any], context: Context) async throws -> [String: Any] {
        let action = command["action"] as! String, target = command["targetID"] as? String ?? "", request = command["requestID"] as! String
        switch action {
        case "chooseClient":
            let selected = try await chooseLocation(folder: false)
            let replacement = try GitClient(executable: selected)
            try await replacement.verify()
            defaults.set(selected.path, forKey: executableKey)
            active.repository = nil; retained?.repository = nil; dirtyProbe = true
            return [:]
        case "chooseParent":
            let parent = try await chooseLocation(folder: true), verified = try FileOperationItem(parent)
            guard verified.directory else { throw GitFailure.invalidReference }
            let id = UUID().uuidString; parentChoices[id] = verified
            if parentChoices.count > 16 { parentChoices = [id: verified] }
            return ["parentID": id, "path": parent.path]
        case "clone":
            guard let plan = clonePlans.removeValue(forKey: target), plan.contextID == context.id else { throw GitFailure.stale }
            let client = try client(); try await client.verify()
            let url = try await client.clone(plan.address, destination: plan.destination, name: plan.name)
            let id = UUID().uuidString; clones[id] = try FileOperationItem(url)
            if clones.count > 32 { clones = [id: clones[id]!] }
            return ["cloneID": id, "path": url.path]
        case "openClone":
            guard let chosen = clones[target] else { throw GitFailure.stale }
            guard let host else { throw GitFailure.stale }
            try chosen.verify(); try await host.openClonedFolder(chosen.url); return [:]
        case "init":
            guard context === active, context.state == "uninitialized", let target = context.uninitializedFolder else { throw GitFailure.stale }
            let client = try client()
            try await client.initialize(in: target); return [:]
        default: break
        }
        guard context.state == "ready", let repository = context.repository, let status = context.status else { throw GitFailure.notRepository }
        switch action {
        case "reveal":
            let location = try FileOperationItem(repository.identity.root)
            guard try await client().probe(at: location.url) == repository.identity else { throw GitFailure.stale }
            try location.verify(); FinderReveal.openDirectory(location.url)
        case "openFile":
            guard let change = context.files[target] else { throw GitFailure.stale }
            let root = repository.identity.root, url = root.appendingPathComponent(change.path).standardizedFileURL
            guard url.path.hasPrefix(root.path == "/" ? "/" : root.path + "/"),
                  let item = try? FileOperationItem(url), !item.directory else { throw GitFailure.stale }
            try item.verify(); guard NSWorkspace.shared.open(url) else { throw GitFailure.unavailable }
        case "history":
            let offset = command["offset"] as! Int, commits = try await repository.commits(offset: offset, limit: 50)
            return ["rows": historyRows(commits, context: context), "offset": offset, "more": commits.count == 50]
        case "diff":
            guard let change = context.files[target] else { throw GitFailure.stale }
            return ["diff": try await repository.diff(change, staged: command["staged"] as! Bool)]
        case "stage", "unstage":
            let ids = command["targetIDs"] as! [String], files = ids.compactMap { context.files[$0] }
            guard files.count == ids.count else { throw GitFailure.stale }
            try await withLocks(repository, request: request, paths: Set(files.map(\.path))) {
                try await repository.setStaged(files, staged: action == "stage")
            }
        case "commit":
            guard command["snapshotID"] as? String == context.snapshotID else { throw GitFailure.stale }
            try await repository.commit(command["text"] as! String, staged: status.changes.filter(\.staged), head: status.head.commit)
        case "refs", "fetch":
            let names: [String]
            if target.isEmpty { names = status.remotes.map(\.name) }
            else if let remote = context.remotes[target] { names = [remote.name] }
            else { throw GitFailure.stale }
            return ["remotes": try await repository.updateRemotes(names, fetch: action == "fetch")]
        case "switch":
            guard let ref = context.refs[target] else { throw GitFailure.stale }
            let name = command["name"] as! String, confirmed = command["detached"] as! Bool
            try await withLocks(repository, request: request) {
                try await repository.switchReference(ref, name: name.isEmpty ? nil : name, confirmedDetached: confirmed)
            }
        case "abort":
            guard command["snapshotID"] as? String == context.snapshotID, let operation = status.operation else { throw GitFailure.stale }
            try await withLocks(repository, request: request) { try await repository.abort(operation) }
            context.drafts.removeAll()
        case "remoteChoices":
            guard let remote = context.remotes[target], let direction = GitSyncTarget.Kind(rawValue: command["direction"] as! String) else { throw GitFailure.stale }
            let choice = try await repository.chooseRemote(remote.name, kind: direction), id = UUID().uuidString
            context.syncChoices = [id: (remote.name, direction, choice.branch)]
            return ["choiceID": id, "name": remote.name, "branch": choice.branch, "suggested": choice.suggested ?? "", "references": choice.references]
        case "syncPreview":
            guard let choice = context.syncChoices.removeValue(forKey: target) else { throw GitFailure.stale }
            let plan = try await repository.confirmRemote(choice.remote, kind: choice.kind, branch: choice.branch, remoteBranch: command["name"] as! String)
            let id = UUID().uuidString; context.syncPlans = [id: plan]
            return ["planID": id, "branch": plan.branch, "remote": plan.remote, "remoteBranch": plan.remoteBranch, "commit": plan.localCommit]
        case "sync":
            guard let plan = context.syncPlans.removeValue(forKey: target) else { throw GitFailure.stale }
            if plan.kind == .pull {
                try await withLocks(repository, request: request) { try await repository.synchronize(plan) }
            } else { try await repository.synchronize(plan) }
        case "conflict":
            guard let file = context.files[target], file.conflict, let scratch = host?.gitScratch else { throw GitFailure.stale }
            let draft = try await repository.conflict(at: file.path, scratch: scratch), id = UUID().uuidString
            context.drafts = [id: draft]
            return ["draftID": id, "path": draft.path, "encoding": draft.encodingName, "sections": draft.sections,
                    "currentExists": draft.current != nil, "incomingExists": draft.incoming != nil, "savedResult": draft.savedResult as Any? ?? NSNull(),
                    "canRebuildBlocks": draft.canRebuildBlocks,
                    "blocks": draft.blocks.map { ["line": $0.line, "current": $0.current, "ancestor": $0.ancestor, "incoming": $0.incoming] }]
        case "writeConflict":
            guard let draft = context.drafts[target] else { throw GitFailure.stale }
            func choice(_ name: String, _ text: String = "") -> GitConflictChoice? {
                switch name {
                case "current": return .current
                case "incoming": return .incoming
                case "both": return .both
                case "edited": return .edited(text)
                default: return nil
                }
            }
            let choices = (command["choices"] as! [[String: String]]).map { choice($0["choice"]!, $0["text"]!) }
            let resolved = command["resolved"] as! Bool, selected = command["whole"] as! String
            let whole: GitConflictChoice? = selected == "savedResult" ? .savedResult : choice(selected)
            let saved = try await withLocks(repository, request: request, paths: [draft.path]) {
                try await repository.saveConflict(draft, choices: choices, whole: whole, rebuild: command["rebuild"] as! Bool, resolve: resolved)
            }
            switch saved {
            case .resolved: context.drafts[target] = nil; return ["resolved": true]
            case .saved(let updated, let warning):
                context.drafts[target] = updated
                return ["saved": true, "warning": warning ?? ""]
            }
        default: throw BridgeFailure.malformed
        }
        return [:]
    }
    private func withLocks<T>(_ repo: GitRepository, request: String, paths: Set<String>? = nil, _ work: () async throws -> T) async throws -> T {
        guard let host else { throw GitFailure.stale }
        try await host.lockGitDocuments(repo.identity.root, paths: paths, operation: request)
        defer { host.unlockGitDocuments(request) }
        return try await work()
    }
    private func describe(_ error: Error) -> String {
        switch error as? GitFailure {
        case .unavailable: return settings.text("没有找到可用的 Git 客户端。请重试或选择已安装的 Git。", "No Git client found. Retry or select an installed Git executable.")
        case .invalidAddress: return settings.text("请输入无内嵌口令的 HTTPS 或 SSH 仓库地址，且只使用有效的子目录名称。", GitFailure.invalidAddress.description)
        case .destinationExists: return settings.text("目标已存在。请修改子目录名称或选择另一个目录。", GitFailure.destinationExists.description)
        case .stale: return settings.text("仓库、目标或文件状态已变化。请刷新后重新选择。", GitFailure.stale.description)
        case .busy: return settings.text("请先完成正在进行的 Git 操作。", GitFailure.busy.description)
        case .binaryConflict: return settings.text("该冲突不能作为受支持的 Unicode 文本处理，可用外部 Git 工具解决。", GitFailure.binaryConflict.description)
        case .unmatchedConflict: return settings.text("无法将磁盘中的冲突块与 Git 索引对应。已有修改已保留，请用外部 Git 工具处理此文件。", GitFailure.unmatchedConflict.description)
        case .cancelled: return settings.text("Git 操作已取消。", GitFailure.cancelled.description)
        case .unsafeConfiguration: return settings.text("当前 Git 配置含不受支持的传输方式或外部程序。", GitFailure.unsafeConfiguration.description)
        default: break
        }
        if error is CancellationError { return settings.text("Git 操作已取消。", GitFailure.cancelled.description) }
        if error as? FileStoreFailure == .targetAlreadyOpen {
            return settings.text("请先处理仓库内未保存的文档或正在执行的文件任务。", "Finish unsaved documents or running file tasks in this repository first.")
        }
        return String(describing: error)
    }
}
