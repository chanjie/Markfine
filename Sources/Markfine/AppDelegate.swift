import AppKit
import Darwin
import ImageIO
import MarkfineCore
import UniformTypeIdentifiers
import WebKit

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSMenuItemValidation, WKNavigationDelegate, WKScriptMessageHandler {
    private let resources: EditorResources
    private let sessionID = UUID().uuidString
    private let capability = UUID().uuidString + UUID().uuidString
    private let world = WKContentWorld.world(name: "Markfine.TrustedEditor")
    private let store = FileDocumentStore()
    private let workspace = WorkspaceStore()
    private let locationOpenQueue = LocationOpenQueue()
    private let recent = RecentLocations()
    private let positions = ReadingPositions()
    private var pendingPositions: [String: ReadingPosition] = [:]
    private var recentIDs: [String: URL] = [:]
    private var openingRecents: Set<URL> = []
    private var runtime: RuntimeDataStore!
    private var recentMenu: NSMenu?
    private var latestWorkspaceRequest: String?
    private var latestLinkSourceID: String?
    private var unsupportedFiles: [String: URL] = [:]
    private var unsupportedIdentities: [String: FileIdentity] = [:]
    private var images: ImageStore!
    private var gate: BridgeGate { BridgeGate(sessionID: sessionID, capability: capability, documentIDs: Set(documents.keys).union(unsupportedFiles.keys)) }
    private var documents: [String: FileDocumentMetadata] = [:]
    private var states: [String: (revision: Int, dirty: Bool, pending: Bool)] = [:]
    private var saving: Set<String> = []
    private let documentWatcher = DocumentWatcher()
    private var externalChecking: Set<String> = []
    private var externalRescan: Set<String> = []
    private var reloading: Set<String> = []
    private var keptExternal: Set<String> = []
    private var externalNotices: [String: String] = [:]
    private var fileOperationLocks: Set<String> = []
    private var activeFileOperation: String?
    private var fileRequests: Set<String> = []
    private var workspaceMutationExecuting = false
    private var opening = 0
    private var pendingURLs: [URL] = []
    private var webView: WKWebView!
    private var window: NSWindow?
    private var ready = false
    private var initialLoadFinished = false
    private var mermaidLoaded = false
    private var closeApproved = false
    private var closeRequest: (id: String, terminating: Bool)?
    private var pasteTask: (id: String, documentID: String, task: Task<Void, Never>)?
    private var pasteRun = UUID()
    private var retryInput: ClipboardInput?
    private var retryCommand: [String: Any]?
    private var retryDropInputs: [ClipboardInput]?
    private var pendingDrop: (id: String, documentID: String, inputs: [ClipboardInput])?
    private var pasteUsesS3 = false
    private var pasteAwaitingDecision = false
    private var copying: Set<String> = []
    private var copiedRequests: [String] = []
    private var clipboardGeneration = UUID()
    private struct CopyReservation { let documentID: String; let generation: UUID; let changeCount: Int }
    private var copyTickets: [String: CopyReservation] = [:]
    private var activeDocumentID: String?
    private var webFailed = false
    private var ruleRoot: URL?
    private let settings = ApplicationSettings()
    private let imageStorage = S3Settings(vault: KeychainVault())
    private var remoteImages: S3ImageService!
    private let ordinaryRemoteImages = RemoteImageService()
    private lazy var preferencesController = PreferencesController(settings: settings, storage: imageStorage)
    private lazy var outputController = DocumentOutputController(settings: settings)
    private let notifications = ExportNotifications()
    private lazy var updates = UpdateChecks(settings: settings)
    private var availableRelease: PublishedRelease?
    private var viewReleaseMenuItem: NSMenuItem?
    private var pendingUpdateStatus: (UpdateChecks.Result, Bool)?
    private var pendingUpdateNotes = false
    private struct TemporaryImageAccess {
        var local: Set<String> = []
        var remote: Set<String> = []
    }
    private var temporaryImageAccess: [String: TemporaryImageAccess] = [:]
    private var imageRevisions: [String: String] = [:]
    private var activeImageRoot: WorkspaceImageRoot?
    private var gitRepository: GitRepository?
    private var gitRepositoryFingerprint = ""
    private var gitOperationTask: Task<Void, Never>?
    private var gitStateGeneration = ""
    private var homeRevision = UUID()
    private var priorImageSettings = (local: false, remote: false)
    private var pendingExportLocationNotice = false
    private var pendingExportReveal: URL?
    private var preferences: [String: Any] { settings.values }
    private var readingEnabled = false
    private let windowPaper = WindowPaper()
    private let quitHint = QuitShortcutHint()
    private lazy var quitShortcut = QuitShortcut(showHint: { [weak self] in
        guard let self, NSApp.isActive, let content = (NSApp.keyWindow ?? NSApp.mainWindow)?.contentView else { return }
        self.quitHint.show(self.settings.text("按住 ⌘Q 以退出", "Hold ⌘Q to quit"), in: content)
    }, quit: {
        if NSApp.isActive { NSApp.terminate(nil) }
    })
    private var quitShortcutMonitor: Any?
    private var physicalShortcutMonitor: Any?
    private var magnificationMonitor: Any?
    private var savingDiagram = false
    private var diagramSaveRequests: [String] = []
    private func l(_ text: String) -> String {
        guard settings.english else { return text }
        if text.hasPrefix("文件操作失败") { return text.replacingOccurrences(of: "文件操作失败", with: "File operation failed").replacingOccurrences(of: "（", with: " (").replacingOccurrences(of: "，", with: ", ").replacingOccurrences(of: "）", with: ")") }
        return nativeEnglish[text] ?? text
    }

    init(resources: EditorResources) { self.resources = resources }

    func prepareNotifications() {
        notifications.unavailable = { [weak self] in
            guard let self else { return }
            if self.ready { self.notice(self.settings.text("导出文件已移动或不可用。", "The exported file has moved or is unavailable.")) }
            else { self.pendingExportLocationNotice = true }
        }
        notifications.reveal = { [weak self] url in
            guard let self else { return }
            if self.initialLoadFinished { self.revealExport(url) } else { self.pendingExportReveal = url }
        }
        notifications.updateSelected = { [weak self] in self?.showUpdateNotes() }
        notifications.activate()
    }
    private func revealExport(_ url: URL) {
        guard (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else {
            notice(settings.text("导出文件已移动或不可用。", "The exported file has moved or is unavailable.")); return
        }
        FinderReveal.show(url)
    }
    func applicationDidFinishLaunching(_ notification: Notification) {
        Task { @MainActor in do { try await start() } catch { fail("startupFailure", error) } }
    }

    private func start() async throws {
        let base = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("Markfine", isDirectory: true)
        runtime = try RuntimeDataStore(url: base.appendingPathComponent("Runtime", isDirectory: true))
        notifications.diagnostic = { [weak self] event, error in self?.record(event, error, level: "warning") }
        images = try ImageStore(root: base.appendingPathComponent("Staging", isDirectory: true), sessionID: sessionID)
        remoteImages = S3ImageService(settings: imageStorage, images: images)
        documentWatcher.changed = { [weak self] ids in self?.checkExternalDocuments(ids) }
        priorImageSettings = (settings.externalLocalImages, settings.remoteImages)
        await images.cleanStaleSessions()
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        // This WebView displays only our offline page, never browses the web. Disable the
        // optional website-reputation lookup service; CSP and native navigation gates stay on.
        configuration.preferences.isFraudulentWebsiteWarningEnabled = false
        configuration.setURLSchemeHandler(EditorScheme(resources: resources, images: images, diagnostic: { [weak self] error in self?.record("resourceReadFailure", error) }, remoteImage: { [weak self] id, source in
            guard let self, self.documents[id]?.isMarkdown == true else { throw ImageStoreFailure.denied }
            return try await self.remoteImages.read(documentID: id, source: source)
        }, previewImage: { [weak self] request in
            guard let self else { throw CancellationError() }
            return try await self.readPreviewImage(request)
        }, previewFailure: { [weak self] request, failure in
            guard let self, self.imageRevisions[request.documentID] == request.revision else { return }
            self.emit(["kind": "imagePreviewFailure", "documentID": request.documentID, "revision": request.revision,
                       "source": request.source, "reason": failure.rawValue])
        }), forURLScheme: "markfine")
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.userContentController.add(self, contentWorld: world, name: "markfine")
        let context: [String: Any] = ["protocolVersion": 1, "sessionID": sessionID, "capability": capability]
        let json = String(decoding: try JSONSerialization.data(withJSONObject: context), as: UTF8.self)
        configuration.userContentController.addUserScript(WKUserScript(
            source: "globalThis.__markfineBootstrap = \(json);\n" + String(decoding: try resources.data("app.js"), as: UTF8.self),
            injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: world))
        let dropView = EditorDropView(frame: NSRect(x: 0, y: 0, width: 1080, height: 760), configuration: configuration)
        dropView.registerForDraggedTypes(Array(Set(dropView.registeredDraggedTypes + ClipboardReader.imageTypes)))
        dropView.acceptsImages = { [weak self] in self?.canDropImages() == true }
        dropView.imageDrop = { [weak self] inputs, point in self?.prepareDrop(inputs, point: point) == true }
        dropView.dropFailed = { [weak self] error in self?.notice(self?.l(String(describing: error)) ?? "") }
        webView = dropView
        webView.navigationDelegate = self
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsMagnification = false
        setAvailableRelease(updates.discoveredRelease)
        configureWindow(); configureMenu(); updateBackground()
        quitShortcutMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp, .flagsChanged, .leftMouseDown, .rightMouseDown, .otherMouseDown]) { [weak self] event in
            guard let self, NSApp.isActive else { return event }
            return self.quitShortcut.handle(event)
        }
        let cache = try runtime.startSession()
        try FileManager.default.createDirectory(at: cache, withIntermediateDirectories: true)
        ruleRoot = cache
        let rules = """
        [{"trigger":{"url-filter":"^https?://"},"action":{"type":"block"}},
         {"trigger":{"url-filter":"^wss?://"},"action":{"type":"block"}},
         {"trigger":{"url-filter":"^ftp://"},"action":{"type":"block"}}]
        """
        let list: WKContentRuleList = try await withCheckedThrowingContinuation { continuation in
            WKContentRuleListStore(url: cache).compileContentRuleList(forIdentifier: "MarkfineNoNetwork", encodedContentRuleList: rules) { list, error in
                if let list { continuation.resume(returning: list) }
                else { continuation.resume(throwing: error ?? ImageStoreFailure.unavailable) }
            }
        }
        webView.configuration.userContentController.add(list)
        webView.load(URLRequest(url: EditorScheme.page))
        window?.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true)
        updates.didCheck = { [weak self] result, manual in self?.updateCheckFinished(result, manual: manual) }
        updates.start()
        if settings.automaticUpdateChecks && updates.claimPermissionRequest() {
            Task { await notifications.prepare() }
        }
    }

    private func configureWindow() {
        // Keep the native title bar permanently outside the WebView.
        let window = NSWindow(contentRect: webView.frame, styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = ""
        // Keep the standard AppKit title bar. A transparent title bar routes blank-area
        // double-clicks through the window-drag path instead of macOS zoom/fill handling.
        window.titlebarAppearsTransparent = false
        window.titlebarSeparatorStyle = .none
        window.tabbingMode = .disallowed // Documents use the editor's existing tabs, not a second native tab bar.
        window.backgroundColor = NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? NSColor(srgbRed: 0.141, green: 0.169, blue: 0.153, alpha: 1) : NSColor(srgbRed: 0.984, green: 0.988, blue: 0.980, alpha: 1)
        }
        webView.underPageBackgroundColor = window.backgroundColor
        window.minSize = NSSize(width: 720, height: 480)
        let content = NSView(frame: webView.frame)
        webView.frame = content.bounds
        webView.autoresizingMask = [.width, .height]
        content.addSubview(webView)
        window.isReleasedWhenClosed = false; window.contentView = content; window.delegate = self; window.center()
        if !pendingURLs.isEmpty, let screen = window.screen ?? NSScreen.main { window.setFrame(screen.visibleFrame, display: false) }
        self.window = window
        // An input method may translate Ctrl-Shift-Backquote to “·” before WebKit
        // emits a usable DOM code. Route only this physical chord in our main window;
        // the existing editor command still validates focus, editability and composition.
        physicalShortcutMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, let window = self.window, NSApp.isActive, NSApp.keyWindow === window, window.attachedSheet == nil,
                  event.keyCode == 50,
                  event.modifierFlags.intersection([.command, .option, .control, .shift]) == [.control, .shift] else { return event }
            Task { @MainActor in
                do { _ = try await self.deliver(["kind": "hostCommand", "action": "strike"]) }
                catch { self.fail("hostDeliveryFailure", error) }
            }
            return nil
        }
        // A local monitor consumes each native delta before it can enter WebKit's
        // gesture arbitration. Do not reset an in-progress gesture recognizer or
        // forward the same physical pinch as both a native delta and a DOM event.
        magnificationMonitor = NSEvent.addLocalMonitorForEvents(matching: .magnify) { [weak self] event in
            guard let self, let window = self.window, event.window === window,
                  NSApp.keyWindow === window, window.attachedSheet == nil, self.ready, !self.webFailed else { return event }
            let delta = Double(event.magnification)
            if delta.isFinite, delta != 0, event.phase != .cancelled {
                self.enqueueDelivery(["kind": "hostCommand", "action": "zoom", "factor": max(0.1, 1 + delta)]) { [weak self] result in
                    if case .failure(let error) = result { self?.fail("hostDeliveryFailure", error) }
                }
            }
            return nil
        }
    }

    func applicationDidResignActive(_ notification: Notification) {
        quitShortcut.cancel()
        quitHint.hide()
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        updates.refresh()
        showPendingUpdateStatus()
        refreshDocumentWatches()
        checkExternalDocuments(Set(documents.keys))
    }

    func applicationWillTerminate(_ notification: Notification) {
        updates.stop()
        documentWatcher.stop()
        if let quitShortcutMonitor { NSEvent.removeMonitor(quitShortcutMonitor) }
        quitShortcutMonitor = nil
        if let physicalShortcutMonitor { NSEvent.removeMonitor(physicalShortcutMonitor) }
        physicalShortcutMonitor = nil
        if let magnificationMonitor { NSEvent.removeMonitor(magnificationMonitor) }
        magnificationMonitor = nil
    }

    private func configureMenu() {
        let main = NSMenu()
        func menu(_ name: String) -> NSMenu {
            let item = NSMenuItem(); let menu = NSMenu(title: l(name)); item.submenu = menu; main.addItem(item); return menu
        }
        let app = menu("Markfine")
        app.addItem(withTitle: l("关于 Markfine"), action: #selector(showAbout(_:)), keyEquivalent: "").target = self
        add(settings.text("检查更新…", "Check for Updates…"), key: "", action: "checkUpdates", to: app)
        let viewRelease = NSMenuItem(title: updateEntryTitle, action: #selector(viewAvailableRelease(_:)), keyEquivalent: "")
        viewRelease.target = self; viewRelease.isHidden = availableRelease == nil
        app.addItem(viewRelease); viewReleaseMenuItem = viewRelease
        add("首选项…", key: ",", action: "preferences", to: app)
        add(settings.text("缓存清理…", "Clear App Data…"), key: "", action: "clearCache", to: app)
        app.addItem(.separator())
        app.addItem(withTitle: l("隐藏 Markfine"), action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.addItem(.separator())
        let quitItem = app.addItem(withTitle: l("退出 Markfine"), action: #selector(quitFromMenu(_:)), keyEquivalent: "q")
        quitItem.target = self
        let file = menu("文件")
        add("新建", key: "n", action: "new", to: file)
        add("新建标签页", key: "t", action: "new", to: file)
        add("打开…", key: "o", action: "open", to: file)
        let recentItem = NSMenuItem(title: settings.text("打开最近", "Open Recent"), action: nil, keyEquivalent: "")
        let recentMenu = NSMenu(); recentItem.submenu = recentMenu; file.addItem(recentItem); self.recentMenu = recentMenu; updateRecentMenu()
        file.addItem(.separator()); add("保存", key: "s", action: "save", to: file)
        add(settings.text("导出…", "Export…"), key: "e", modifiers: [.command, .shift], action: "export", to: file)
        add(settings.text("打印…", "Print…"), key: "p", action: "print", to: file)
        file.addItem(.separator()); add("关闭标签页", key: "w", action: "close", to: file)
        add("关闭窗口", key: "w", modifiers: [.command, .shift], action: "closeWindow", to: file)
        let edit = menu("编辑")
        add("撤销", key: "z", action: "undo", to: edit)
        add("重做", key: "z", modifiers: [.command, .shift], action: "redo", to: edit)
        edit.addItem(.separator())
        add("剪切", key: "x", action: "cut", to: edit); add("复制", key: "c", action: "copy", to: edit)
        edit.addItem(withTitle: l("全选"), action: Selector("selectAll:"), keyEquivalent: "a")
        add("粘贴", key: "v", action: "paste", to: edit)
        edit.addItem(.separator())
        add(settings.text("删除整行", "Delete Line"), key: "k", modifiers: [.command, .shift], action: "deleteLine", to: edit)
        add(settings.text("删除整段", "Delete Paragraph"), key: "k", modifiers: [.command, .option, .shift], action: "deleteParagraph", to: edit)
        edit.addItem(.separator())
        add("查找", key: "f", action: "find", to: edit)
        add("下一个匹配", key: "g", action: "findNext", to: edit)
        add("上一个匹配", key: "g", modifiers: [.command, .shift], action: "findPrevious", to: edit)
        let format = menu("格式")
        for level in 1...6 { add("标题 \(level)", key: String(level), action: "heading\(level)", to: format) }
        add("普通段落", key: "0", action: "heading0", to: format)
        format.addItem(.separator())
        for (title, key, modifiers, action) in [
            ("加粗", "b", NSEvent.ModifierFlags.command, "bold"), ("斜体", "i", .command, "italic"),
            ("行内代码", "k", [.command, .option], "inlineCode"), ("删除线", "`", [.control, .shift], "strike"),
            ("链接", "k", .command, "link"), ("图片引用", "i", [.command, .control], "image"),
            ("代码块", "c", [.command, .option], "codeBlock"), ("引用块", "q", [.command, .option], "quote"),
            ("有序列表", "o", [.command, .option], "ordered"), ("无序列表", "u", [.command, .option], "unordered"),
            ("任务列表", "x", [.command, .option], "task"), ("表格", "t", [.command, .option], "table"),
            ("增加缩进", "]", .command, "indent"), ("减少缩进", "[", .command, "outdent")
        ] { add(title, key: key, modifiers: modifiers, action: action, to: format) }
        let view = menu("显示")
        add("显示／隐藏目录", key: "l", modifiers: [.command, .shift], action: "toggleOutline", to: view)
        add("阅读／编辑模式", key: "r", modifiers: [.command, .shift], action: "toggleReading", to: view)
        add(settings.text("所见即所得／源代码", "Live Editing / Source"), key: "/", action: "toggleSource", to: view)
        add(settings.text("专注编辑", "Focus Editing"), key: "", action: "toggleFocus", to: view)
        view.items.last?.state = preferences["focusMode"] as? Bool == true ? .on : .off
        add(settings.text("在文件树中定位当前文件", "Reveal Current File in File Tree"), key: "", action: "locateWorkspaceFile", to: view)
        add("显示／隐藏行号", key: "n", modifiers: [.command, .shift], action: "toggleLineNumbers", to: view)
        view.addItem(.separator())
        add("放大内容", key: "=", action: "zoomIn", to: view)
        add("放大内容", key: "+", action: "zoomIn", to: view)
        view.items.last?.isHidden = true; view.items.last?.allowsKeyEquivalentWhenHidden = true
        add("缩小内容", key: "-", action: "zoomOut", to: view)
        add("恢复实际大小", key: "0", modifiers: [.command, .option], action: "zoomReset", to: view)
        let windows = menu("窗口")
        windows.addItem(withTitle: l("最小化"), action: #selector(NSWindow.miniaturize(_:)), keyEquivalent: "m")
        add("下一标签页", key: "\t", modifiers: .control, action: "nextTab", to: windows)
        add("上一标签页", key: "\t", modifiers: [.control, .shift], action: "previousTab", to: windows)
        let help = menu("帮助"); add(settings.text("Markfine 帮助", "Markfine Help"), key: "", action: "userGuide", to: help)
        add("快捷键说明", key: "?", action: "help", to: help); NSApp.helpMenu = help
        NSApp.mainMenu = main; NSApp.windowsMenu = windows
    }

    private func add(_ title: String, key: String, modifiers: NSEvent.ModifierFlags = .command, action: String, to menu: NSMenu) {
        let item = NSMenuItem(title: l(title), action: #selector(menuCommand(_:)), keyEquivalent: key)
        item.keyEquivalentModifierMask = modifiers; item.target = self; item.representedObject = action; menu.addItem(item)
    }
    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        let active = activeDocumentID.flatMap { documents[$0] }
        switch item.representedObject as? String {
        case "toggleReading": return active != nil && (readingEnabled || pasteTask == nil)
        case "toggleSource", "toggleFocus": return !readingEnabled && active?.isMarkdown == true
        case "locateWorkspaceFile":
            return !readingEnabled && activeImageRoot != nil && (active?.url != nil || activeDocumentID.flatMap { unsupportedIdentities[$0] } != nil)
        default: return true
        }
    }
    @objc private func menuCommand(_ item: NSMenuItem) {
        if let url = item.representedObject as? URL { openRecent(url); return }
        guard let action = item.representedObject as? String else { return }
        if ["copy", "cut", "paste", "undo", "redo"].contains(action), NSApp.keyWindow !== window {
            NSApp.sendAction(Selector(action + ":"), to: nil, from: self); return
        }
        if (action == "close" || action == "closeWindow"), preferencesController.closeIfKey() { return }
        if (action == "close" || action == "closeWindow"), let key = NSApp.keyWindow, key !== window {
            // About and native system panels must never close a document in a background window.
            if let panel = key as? NSSavePanel { panel.cancel(item) }
            else if let parent = key.sheetParent { parent.endSheet(key, returnCode: .cancel) }
            else { key.performClose(item) }
            return
        }
        if action == "clearRecent" { recent.clear(); updateRecentMenu(); return }
        if action == "checkUpdates" { updates.checkManually(); return }
        if action == "toggleWorkspaceRecents" { settings.set("showWorkspaceRecents", preferences["showWorkspaceRecents"] as? Bool != true); preferencesChanged(); return }
        if action == "clearCache" {
            guard let window, let runtime else { return }
            CacheCleanupController.show(window: window, runtime: runtime, settings: settings, recent: recent, positions: positions) { [weak self] clearedPositions in
                guard let self else { return }; self.preferencesChanged(); self.updateRecentMenu()
                if clearedPositions { self.pendingPositions.removeAll(); self.emit(["kind": "clearPositions"]) }
                self.notice(self.settings.text("已清理可清理的所选数据，使用中的依赖已保留。", "Selected removable app data cleared. Active dependencies were kept."))
            }; return
        }
        if action == "preferences" { showPreferences() }
        else if action == "closeWindow" { window?.performClose(nil) }
        else {
            // Enqueue while handling the menu action, before subsequent keyboard IPC.
            // An initial Task hop can let the first typed character overtake formatting.
            enqueueDelivery(["kind": "hostCommand", "action": action]) { [weak self] result in
                guard let self else { return }
                switch result {
                case .success(let value):
                    if value as? Bool != true && ["copy", "cut", "paste", "undo", "redo"].contains(action) { NSApp.sendAction(Selector(action + ":"), to: nil, from: self) }
                case .failure(let error): self.fail("hostDeliveryFailure", error)
                }
            }
        }
    }

    private func showPreferences(tab: String? = nil) {
        preferencesController.onStorageChange = { [weak self] in self?.storageChanged() }
        preferencesController.onUpdateChecksChange = { [weak self] in
            guard let self else { return }
            if self.settings.automaticUpdateChecks {
                // An explicit opt-in is the only time update checks can ask for notification permission.
                if self.updates.claimPermissionRequest() { Task { await self.notifications.prepare(); self.updates.refresh() } }
                else { self.updates.refresh() }
            } else { self.refreshUpdateChecks() }
        }
        preferencesController.onImageHelp = { [weak self] in
            guard let self else { return }
            self.window?.makeKeyAndOrderFront(nil)
            self.emit(["kind": "hostCommand", "action": "imageLoadingHelp"])
        }
        preferencesController.onChange = { [weak self] in self?.preferencesChanged() }; preferencesController.show(tab: tab)
    }
    private func storageChanged() {
        if pasteUsesS3, !pasteAwaitingDecision, let current = pasteTask { cancelPaste(id: current.id, documentID: current.documentID) }
        Task { await remoteImages.invalidate() }
        emit(["kind": "imageStorage", "value": imageStorage.editorInfo])
        preferencesController.refresh()
    }
    private func preferencesChanged() {
        refreshUpdateChecks()
        recent.enforceLimit()
        emit(["kind": "preferences", "preferences": preferences]); configureMenu(); updateWindowTitle(); updateBackground()
        let images = (local: settings.externalLocalImages, remote: settings.remoteImages)
        if images != priorImageSettings { priorImageSettings = images; refreshImagePolicies() }
    }
    private func localImageAllowed(_ request: ImagePreviewRequest) -> Bool {
        settings.externalLocalImages || temporaryImageAccess[request.documentID]?.local.contains(request.source) == true
    }
    private func readPreviewImage(_ request: ImagePreviewRequest, cachedOnly: Bool = false) async throws -> LocalImage {
        let id = request.documentID
        guard documents[id]?.isMarkdown == true, imageRevisions[id] == request.revision else { throw CancellationError() }
        let image: LocalImage
        switch PreviewImageReference(request.source) {
        case .local:
            image = try await images.readPreview(documentID: id, source: request.source, workspace: activeImageRoot,
                                                  allowExternal: localImageAllowed(request))
        case .remote(let url):
            guard settings.remoteImages || temporaryImageAccess[id]?.remote.contains(request.source) == true else { throw PreviewImageFailure.remotePolicy }
            image = try await ordinaryRemoteImages.read(url, documentID: id, revision: request.revision, cachedOnly: cachedOnly)
        case nil: throw PreviewImageFailure.unsupported
        }
        try Task.checkCancellation()
        guard imageRevisions[id] == request.revision else { throw CancellationError() }
        return image
    }
    private func previewOptions(for metadata: FileDocumentMetadata) -> [String: Any] {
        let temporary = temporaryImageAccess[metadata.id] ?? TemporaryImageAccess()
        let directory = metadata.url?.deletingLastPathComponent().path
        let within = metadata.url.flatMap { activeImageRoot?.relativeDirectory(containing: $0) }
        return ["revision": imageRevisions[metadata.id]!, "directory": directory as Any? ?? NSNull(),
                "workspaceDirectory": within as Any? ?? NSNull(), "local": settings.externalLocalImages, "remote": settings.remoteImages,
                "localOnce": Array(temporary.local), "remoteOnce": Array(temporary.remote)]
    }
    private func refreshImagePolicies(_ id: String? = nil) {
        let affected = id.map { documents[$0].map { [$0] } ?? [] } ?? Array(documents.values)
        var policies: [String: [String: Any]] = [:]
        for metadata in affected where metadata.isMarkdown {
            guard let old = imageRevisions[metadata.id] else { continue }
            imageRevisions[metadata.id] = UUID().uuidString
            Task { await ordinaryRemoteImages.discard(revision: old) }
            policies[metadata.id] = previewOptions(for: metadata)
        }
        if !policies.isEmpty { emit(["kind": "imagePolicies", "policies": policies]) }
    }
    private func refreshUpdateChecks() {
        if !settings.automaticUpdateChecks, pendingUpdateStatus?.1 == false { pendingUpdateStatus = nil }
        updates.refresh()
    }

    private func setAvailableRelease(_ release: PublishedRelease?) {
        availableRelease = release
        viewReleaseMenuItem?.isHidden = release == nil
        viewReleaseMenuItem?.title = updateEntryTitle
    }
    private var updateEntryTitle: String {
        guard let release = availableRelease else { return settings.text("查看更新说明…", "View Release Notes…") }
        return settings.text("新版本 \(release.version.number) · 查看更新说明…", "New version \(release.version.number) · View Release Notes…")
    }

    private func updateCheckFinished(_ result: UpdateChecks.Result, manual: Bool) {
        switch result {
        case .available(let release):
            setAvailableRelease(release)
            if manual {
                queueUpdateStatus(result, manual: true)
            } else if updates.beginReminder(release) {
                Task { [weak self] in
                    guard let self else { return }
                    let sent = await self.notifications.announce(release, english: self.settings.english) { self.settings.automaticUpdateChecks }
                    self.updates.finishReminder(release, sent: sent)
                    if !sent, self.settings.automaticUpdateChecks, self.availableRelease?.tag == release.tag {
                        self.queueUpdateStatus(result, manual: false)
                    }
                }
            }
        case .current:
            setAvailableRelease(nil)
            if manual { queueUpdateStatus(result, manual: true) }
        case .failed:
            if manual { queueUpdateStatus(result, manual: true) }
        }
    }

    private func queueUpdateStatus(_ result: UpdateChecks.Result, manual: Bool) {
        if !manual, pendingUpdateStatus?.1 == true { return }
        pendingUpdateStatus = (result, manual)
        showPendingUpdateStatus()
    }

    private func showPendingUpdateStatus() {
        guard initialLoadFinished, NSApp.isActive, let (result, manual) = pendingUpdateStatus else { return }
        pendingUpdateStatus = nil
        let title: String
        let details: String
        let release: PublishedRelease?
        switch result {
        case .available(let found):
            release = found
            title = settings.text("Markfine 有新版本", "Markfine update available")
            details = settings.text("版本 \(found.version.number) 可用。", "Version \(found.version.number) is available.")
        case .current:
            release = nil
            title = settings.text("没有可用的新版本", "No update available")
            details = ""
        case .failed:
            release = nil
            title = settings.text("无法检查更新", "Unable to check for updates")
            details = settings.text("请稍后重试。", "Try again later.")
        }
        if manual, let parent = NSApp.keyWindow, parent.attachedSheet == nil, parent.sheetParent == nil, NSApp.modalWindow == nil {
            let alert: NSAlert
            if let release {
                let installed = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "—"
                alert = UpdateNotesAlert.make(release: release, installed: installed, english: settings.english)
            } else {
                alert = NSAlert()
                alert.messageText = title
                alert.informativeText = details
                alert.addButton(withTitle: settings.text("关闭", "Close"))
            }
            alert.beginSheetModal(for: parent) { [weak self] response in
                if response == .alertSecondButtonReturn, let release { self?.openRelease(release) }
            }
        } else if ready, !webFailed {
            notice(release == nil ? title : details + settings.text(" 可从 Markfine 菜单查看更新说明。", " Choose View Release Notes from the Markfine menu."))
        }
    }

    @objc private func viewAvailableRelease(_ sender: NSMenuItem) {
        showUpdateNotes()
    }

    private func showUpdateNotes() {
        guard initialLoadFinished else { pendingUpdateNotes = true; return }
        if let availableRelease {
            queueUpdateStatus(.available(availableRelease), manual: true)
        } else {
            updates.checkManually()
        }
    }

    private func openRelease(_ release: PublishedRelease) {
        if !NSWorkspace.shared.open(release.page), ready, !webFailed {
            notice(settings.text("无法打开 GitHub 版本页面。", "The GitHub release page could not be opened."))
        }
    }
    private func setReadingMode(_ enabled: Bool) {
        readingEnabled = enabled
        // Keep one native content geometry for the lifetime of the window. AppKit handles
        // title-bar gestures and system double-click settings in both presentation modes.
        updateBackground()
    }
    private func updateBackground() {
        let appearance = preferences["appearance"] as? String ?? "system"
        NSApp.appearance = appearance == "dark" ? NSAppearance(named: .darkAqua) : appearance == "light" ? NSAppearance(named: .aqua) : nil
        let theme = preferences[readingEnabled ? "readTheme" : "editTheme"] as? String ?? ApplicationSettings.defaultPageTheme
        window?.backgroundColor = windowPaper.background(theme: theme, resources: resources)
        webView.underPageBackgroundColor = windowPaper.solidBackground(theme: theme) // WK's page fallback cannot use a pattern.
    }
    private func openLink(_ command: [String: Any]) {
        guard let id = command["documentID"] as? String, id == activeDocumentID, closeRequest == nil,
              let metadata = documents[id], let href = command["href"] as? String,
              let request = command["requestID"] as? String else { return }
        latestWorkspaceRequest = request
        latestLinkSourceID = id
        let complete = settings.completeLocalLinkSuffix
        Task { @MainActor in
            await followLink(href, metadata: metadata, request: request, completeSuffix: complete)
        }
    }
    private func followLink(_ href: String, metadata: FileDocumentMetadata, request: String, completeSuffix: Bool) async {
        func isCurrent() -> Bool {
            latestWorkspaceRequest == request && activeDocumentID == metadata.id && documents[metadata.id] == metadata && closeRequest == nil
        }
        do {
            let resolved = try await Task.detached(priority: .userInitiated) {
                try ExternalLink.openingDestination(href, documentURL: metadata.url, parentIdentity: metadata.parentIdentity, completeSuffix: completeSuffix)
            }.value
            guard isCurrent() else { return }
            let target = resolved.url
            if target.isFileURL {
                let values = try target.resourceValues(forKeys: [.isRegularFileKey, .isPackageKey, .contentTypeKey])
                guard values.isRegularFile == true, values.isPackage != true else { throw ExternalLinkFailure.executable }
                if TextDocument.isKnownText(target) || values.contentType?.conforms(to: .text) == true {
                    let fragment = WorkspaceStore.isMarkdown(target) ? URLComponents(url: target, resolvingAgainstBaseURL: false)?.percentEncodedFragment : nil
                    await openLocation(URL(fileURLWithPath: target.path), requestID: request, fragment: fragment,
                                       expectedLink: resolved)
                    return
                }
                guard values.contentType?.conforms(to: .executable) != true else { throw ExternalLinkFailure.executable }
                _ = try ExternalLink.destination(target.absoluteString, documentURL: nil)
                try await Task.detached(priority: .userInitiated) { try resolved.verify() }.value
                guard isCurrent() else { return }
                if let identity = resolved.matchedIdentity, !ExternalLink.matchesFile(target, identity: identity) {
                    throw ExternalLinkFailure.directoryChanged
                }
            } else if isExternalWebLink(target) {
                guard await confirmExternalLink(target), isCurrent() else { return }
            } else {
                throw ExternalLinkFailure.unavailable
            }
            if !NSWorkspace.shared.open(target) { throw ExternalLinkFailure.unavailable }
        } catch {
            guard isCurrent() else { return }
            record("externalLinkRejected", error, level: "warning")
            emit(["kind": "openFailed", "openRequestID": request])
            notice(linkFailureMessage(error))
        }
    }
    private func confirmExternalLink(_ target: URL) async -> Bool {
        guard isExternalWebLink(target), let window else { return false }
        guard window.attachedSheet == nil, NSApp.modalWindow == nil else { return false }
        let alert = NSAlert()
        alert.messageText = settings.text("打开外部链接？", "Open external link?")
        alert.informativeText = settings.text("将在默认浏览器中打开以下地址。请确认你信任该网站。\n\n", "This address will open in your default browser. Confirm that you trust the website.\n\n") + target.absoluteString
        alert.addButton(withTitle: settings.text("取消", "Cancel"))
        alert.addButton(withTitle: settings.text("打开链接", "Open Link")).keyEquivalent = ""
        let response: NSApplication.ModalResponse = await withCheckedContinuation { continuation in
            alert.beginSheetModal(for: window) { continuation.resume(returning: $0) }
        }
        return response == .alertSecondButtonReturn
    }
    private func isExternalWebLink(_ target: URL) -> Bool {
        guard let scheme = target.scheme?.lowercased() else { return false }
        return scheme == "http" || scheme == "https"
    }
    private func confirmSwitchRepository(_ destination: URL) async -> Bool {
        guard let window, window.attachedSheet == nil, NSApp.modalWindow == nil else { return false }
        let alert = NSAlert()
        alert.messageText = settings.text("是否切换到新仓库？", "Switch to the new repository?")
        alert.informativeText = settings.text("已克隆至：\(destination.path)\n当前打开的标签会保留。", "Cloned to: \(destination.path)\nCurrently open tabs will be kept.")
        alert.addButton(withTitle: settings.text("留在当前页面", "Stay Here"))
        alert.addButton(withTitle: settings.text("切换", "Switch")).keyEquivalent = ""
        let response: NSApplication.ModalResponse = await withCheckedContinuation { continuation in
            alert.beginSheetModal(for: window) { continuation.resume(returning: $0) }
        }
        return response == .alertSecondButtonReturn
    }
    private func linkFailureMessage(_ error: Error) -> String {
        switch error as? ExternalLinkFailure {
        case .missing: return settings.text("无法打开链接：文件不存在。", "Cannot open link: the file does not exist.")
        case .inaccessible: return settings.text("无法打开链接：无法读取目标目录。", "Cannot open link: the target folder is inaccessible.")
        case .directoryChanged: return settings.text("无法打开链接：目录或文件已改变。", "Cannot open link: the folder or file has changed.")
        case .unsavedRelativePath: return settings.text("请先保存当前文档，再打开相对链接。", "Save this document before opening a relative link.")
        case .ambiguous(let names): return settings.text("找到多个同名文件，请在链接中写明后缀：", "Multiple files match. Specify the extension in the link: ") + names.joined(separator: " · ")
        default:
            if error as? FileStoreFailure == .externalChange {
                return settings.text("无法打开链接：文件已改变，现有编辑已保留。", "Cannot open link: the file has changed. Existing edits have been retained.")
            }
            return settings.text("无法打开链接：路径无效或目标不安全。", "Cannot open link: the path is invalid or the destination is unsafe.")
        }
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        if !initialLoadFinished { pendingURLs += urls; if let screen = window?.screen ?? NSScreen.main { window?.setFrame(screen.visibleFrame, display: false) }; return }
        for url in urls { Task { @MainActor in await openLocation(url) } }
    }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { window?.deminiaturize(nil); window?.makeKeyAndOrderFront(nil) }; return true
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    private func initializeEditor() async throws {
        let info = try JSONSerialization.jsonObject(with: JSONEncoder().encode(resources.info))
        _ = try await deliver(["kind": "initialize", "build": info, "preferences": preferences])
        _ = try await deliver(["kind": "imageStorage", "value": imageStorage.editorInfo])
        sendRecentLocations()
        let urls = pendingURLs; pendingURLs.removeAll()
        for url in urls { await openLocation(url) }
        initialLoadFinished = true
        let late = pendingURLs; pendingURLs.removeAll()
        for url in late { await openLocation(url) }
        _ = try await deliver(["kind": "initialReady"])
        if pendingUpdateNotes { pendingUpdateNotes = false; showUpdateNotes() }
        showPendingUpdateStatus()
        if pendingExportLocationNotice { pendingExportLocationNotice = false; notice(settings.text("导出文件已移动或不可用。", "The exported file has moved or is unavailable.")) }
        if let url = pendingExportReveal { pendingExportReveal = nil; revealExport(url) }
    }

    private func register(_ loaded: FileDocumentLoad, preview: Bool = false, openRequestID: String = "", fragment: String? = nil) async throws {
        let metadata = loaded.document
        documents[metadata.id] = metadata
        if metadata.isMarkdown { try await images.register(metadata.id, url: metadata.url, parentIdentity: metadata.parentIdentity); if imageRevisions[metadata.id] == nil { imageRevisions[metadata.id] = UUID().uuidString } }
        if let markdown = loaded.markdown {
            states[metadata.id] = (0, false, false)
            var payload: [String: Any] = ["kind": "load", "documentID": metadata.id, "title": metadata.title, "path": metadata.url?.path ?? "", "markdown": markdown, "preview": preview, "openRequestID": openRequestID,
                                        "textFile": !metadata.isMarkdown, "language": metadata.language, "encoding": metadata.encoding]
            if metadata.isMarkdown { payload["imagePolicy"] = previewOptions(for: metadata) }
            if let fragment { payload["fragment"] = fragment }
            if let url = metadata.url, let position = positions.position(for: url) { payload["resume"] = ["mode": position.mode, "line": position.line, "fraction": position.fraction] }
            _ = try await deliver(payload)
        } else {
            var payload: [String: Any] = ["kind": "activate", "documentID": metadata.id, "pin": !preview, "openRequestID": openRequestID]
            if let fragment { payload["fragment"] = fragment }
            _ = try await deliver(payload)
        }
        refreshDocumentWatches()
        if loaded.markdown == nil { checkExternalDocuments([metadata.id]) }
    }
    private func refreshDocumentWatches() { documentWatcher.update(Array(documents.values)) }

    private func detectGit() {
        guard let start = activeImageRoot?.root ?? activeDocumentID.flatMap({ documents[$0]?.url?.deletingLastPathComponent() }) else {
            gitRepository = nil; gitRepositoryFingerprint = ""; emit(["kind": "gitState", "available": false]); return
        }
        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                let client = try GitClient.detected()
                let raw = try await client.run(["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"], in: start, timeout: 8, limit: 32 * 1024).checked()
                let lines = raw.text.split(whereSeparator: \.isNewline).map(String.init)
                guard lines.count >= 3 else { throw GitFailure.notRepository }
                let root = URL(fileURLWithPath: lines[0]).standardizedFileURL
                let gitDir = URL(fileURLWithPath: lines[1], relativeTo: root).standardizedFileURL
                let common = URL(fileURLWithPath: lines[2], relativeTo: root).standardizedFileURL
                let identity = GitRepositoryIdentity(worktree: start, root: root, common: common, gitDir: gitDir)
                guard identity.fingerprint != self.gitRepositoryFingerprint else { await self.refreshGit(); return }
                self.gitRepositoryFingerprint = identity.fingerprint
                self.gitRepository = GitRepository(identity: identity, git: client)
                await self.refreshGit()
            } catch {
                self.gitRepository = nil; self.gitRepositoryFingerprint = ""
                self.emit(["kind": "gitState", "available": false, "error": self.fileError(error)])
            }
        }
    }
    private func refreshGit() async {
        guard let repository = gitRepository else { emit(["kind": "gitState", "available": false]); return }
        do {
            let status = try await repository.status(), refs = try await repository.references(), history = try await repository.history()
            gitStateGeneration = await repository.currentGeneration()
            emit(["kind": "gitState", "available": true, "root": status.identity.root.path,
                  "branch": status.head.branch ?? "", "tag": status.head.tag ?? "", "commit": status.head.commit ?? "",
                  "detached": status.head.detached, "empty": status.empty,
                  "changes": status.changes.map { ["path": $0.path, "status": $0.status, "staged": $0.staged, "conflict": $0.conflict] },
                  "remotes": status.remotes.map { ["name": $0.name, "url": $0.url] },
                  "references": refs.map { ["name": $0.name, "kind": $0.kind, "commit": $0.commit ?? "", "remote": $0.remote ?? "", "local": $0.local] },
                  "history": history.map { ["id": $0.id, "subject": $0.subject] }, "generation": gitStateGeneration])
        } catch { emit(["kind": "gitState", "available": false, "error": fileError(error)]) }
    }
    private func gitOperation(_ command: [String: Any]) {
        guard gitOperationTask == nil else { notice(settings.text("Git 操作正在进行。", "A Git operation is already running.")); return }
        let operation = command["operation"] as! String, remote = command["remote"] as! String
        let reference = command["reference"] as! String, expected = command["expected"] as! String, kind = command["kind"] as! String
        let message = command["message"] as! String, paths = command["paths"] as! [String], request = command["requestID"] as! String
        if ["pull", "switch", "commit"].contains(operation), documents.values.contains(where: { states[$0.id]?.dirty == true }) {
            notice(settings.text("请先处理未保存的文档。Git 操作已停止。", "Finish unsaved documents before this Git operation.")); return
        }
        if operation == "clone" || operation == "init" {
            gitOperationTask = Task { @MainActor [weak self] in
                guard let self else { return }; defer { self.gitOperationTask = nil }
                do {
                    let parent = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first!
                    if operation == "init" {
                        guard let target = self.activeImageRoot?.root ?? self.activeDocumentID.flatMap({ self.documents[$0]?.url?.deletingLastPathComponent() }) else { throw GitFailure.invalidReference }
                        let client = try GitClient.detected()
                        _ = try await client.run(["init", "--initial-branch=main", target.path], in: parent, network: false, timeout: 30).checked()
                        self.notice(self.settings.text("已初始化 Git 仓库。", "Git repository initialized."), autoDismiss: true)
                    } else {
                        let address = try GitAddress(remote)
                        guard GitAddress.validName(reference) else { throw GitFailure.invalidAddress }
                        let destinationParent: URL
                        if let window, window.attachedSheet == nil {
                            let panel = NSOpenPanel(); panel.canChooseDirectories = true; panel.canChooseFiles = false; panel.allowsMultipleSelection = false
                            panel.directoryURL = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
                            let response: NSApplication.ModalResponse = await withCheckedContinuation { continuation in
                                panel.beginSheetModal(for: window) { continuation.resume(returning: $0) }
                            }
                            guard response == .OK, let selected = panel.url else { throw GitFailure.cancelled }
                            destinationParent = selected.standardizedFileURL
                        } else { destinationParent = parent }
                        let destination = destinationParent.appendingPathComponent(reference)
                        guard !FileManager.default.fileExists(atPath: destination.path) else { throw GitFailure.destinationExists }
                        let client = try GitClient.detected()
                        _ = try await client.run(["clone", address.value, destination.path], in: parent, network: true, timeout: 300).checked()
                        let answer = await self.confirmSwitchRepository(destination)
                        if answer { await self.openLocation(destination) }
                        else { self.notice(self.settings.text("已克隆至：", "Cloned to: ") + destination.path, autoDismiss: true) }
                    }
                    self.detectGit(); self.emit(["kind": "gitOperationReceipt", "requestID": command["requestID"]!, "outcome": "success"])
                } catch {
                    self.emit(["kind": "gitOperationReceipt", "requestID": command["requestID"]!, "outcome": "failure", "error": self.fileError(error)])
                }
            }
            return
        }
        guard let repository = gitRepository else { notice(settings.text("当前没有可用仓库。", "No Git repository is available.")); return }
        let generation = gitStateGeneration
        gitOperationTask = Task { @MainActor [weak self] in
            guard let self else { return }; defer { self.gitOperationTask = nil }
            do {
                switch operation {
                case "refresh": break
                case "fetch": _ = try await repository.fetch(remote: remote.isEmpty ? nil : remote, all: remote == "*")
                case "pull": try await repository.pull(remote: remote, expectedBranch: reference)
                case "push": try await repository.push(remote: remote, branch: reference, expectedCommit: expected)
                case "stage": try await repository.stage(paths, expectedGeneration: generation)
                case "unstage": try await repository.unstage(paths, expectedGeneration: generation)
                case "commit": try await repository.commit(message: message, expectedGeneration: generation)
                case "switch": try await repository.switchReference(reference, kind: kind.isEmpty ? "branch" : kind, expectedCommit: expected, allowDetached: kind != "branch")
                case "abort": try await repository.abortMergeOrRebase()
                default: throw GitFailure.invalidReference
                }
                emit(["kind": "gitOperationReceipt", "requestID": request, "outcome": "success"]); await refreshGit(); emit(["kind": "workspaceRefresh"])
            } catch {
                emit(["kind": "gitOperationReceipt", "requestID": request, "outcome": "failure", "error": fileError(error)]); await refreshGit()
            }
        }
    }

    private func checkExternalDocuments(_ ids: Set<String>) {
        let ordered = ids.sorted { a, b in
            if a == activeDocumentID { return true }
            if b == activeDocumentID { return false }
            return a < b
        }
        Task { @MainActor [weak self] in
            guard let self else { return }
            for id in ordered { await self.checkExternal(id) }
        }
    }
    private func externalNotice(_ id: String, _ text: String) {
        guard documents[id] != nil else { return }
        if (externalNotices[id] ?? "") == text { return }
        externalNotices[id] = text.isEmpty ? nil : text
        emit(["kind": "externalStatus", "documentID": id, "text": text])
    }
    private func checkExternal(_ id: String, manual: Bool = false, expectedRevision: Int? = nil, discard: Bool = false) async {
        guard let metadata = documents[id], metadata.url != nil, ready, !webFailed, closeRequest == nil else { return }
        guard externalChecking.insert(id).inserted else {
            if manual { notice(settings.text("正在检查磁盘版本，请稍后刷新。", "Checking the disk version; refresh again shortly.")) }
            else { externalRescan.insert(id) }
            return
        }
        defer {
            externalChecking.remove(id)
            if externalRescan.remove(id) != nil { checkExternalDocuments([id]) }
            refreshDocumentWatches()
        }
        var revision: Int? = expectedRevision ?? states[id]?.revision
        if !manual && (saving.contains(id) || fileOperationLocks.contains(id) || reloading.contains(id)) { return }
        do {
            guard let candidate = try await store.inspectExternal(id, force: manual) else {
                if !keptExternal.contains(id) { externalNotice(id, "") }
                return
            }
            guard documents[id] == metadata, closeRequest == nil, let state = states[id] else { return }
            if !manual { revision = state.revision }
            let changed = settings.text("检测到外部变更。磁盘版本与当前文档存在差异。", "External changes detected. The on-disk version differs from this document.")
            let busy = saving.contains(id) || copying.contains(id) || fileOperationLocks.contains(id) ||
                reloading.contains(id) || pasteTask?.documentID == id || outputController.busy || savingDiagram || state.pending
            guard !busy, revision == state.revision, !state.dirty || manual && discard,
                  manual || !keptExternal.contains(id) else {
                externalNotice(id, changed); return
            }
            reloading.insert(id)
            defer { reloading.remove(id) }
            let accepted = try await deliver(["kind": "reloadDocument", "documentID": id, "revision": state.revision,
                "baselineID": candidate.baselineID, "path": metadata.url!.path, "markdown": candidate.markdown,
                "encoding": candidate.document.encoding, "manual": manual, "discard": discard]) as? Bool == true
            if accepted {
                let refreshed = try await store.acceptExternal(candidate)
                documents[id] = refreshed; keptExternal.remove(id); externalNotice(id, "")
                if refreshed.isMarkdown { refreshImagePolicies(id) }
                updateWindowTitle()
                // Check once more after the handshake in case the file changed
                // while the replacement was being delivered to WebKit.
                if candidate.contentChanged { externalRescan.insert(id) }
                emit(["kind": "workspaceRefresh"])
            } else {
                externalNotice(id, changed)
            }
        } catch {
            guard documents[id] == metadata else { return }
            let message = settings.text("无法读取磁盘版本，当前文档已保留：", "Unable to read the disk version. Current document retained: ") + l(String(describing: error))
            externalNotice(id, message)
            if manual { notice(message) }
        }
    }
    private func createDocument() async {
        guard closeRequest == nil else { return }
        opening += 1; defer { opening -= 1 }
        do { try await register(store.create()) } catch { fail("newDocumentFailure", error) }
    }
    private func openDocument(_ url: URL) async {
        guard closeRequest == nil else { notice(settings.text("请先完成当前关闭操作", "Finish the current close operation first")); return }
        opening += 1; defer { opening -= 1 }
        do { try await register(store.open(url)) } catch { record("documentOpenFailure", error); notice(settings.text("无法打开文档：", "Cannot open document: ") + l(String(describing: error))) }
    }
    private func updateRecentMenu() {
        recent.enforceLimit()
        sendRecentLocations()
        guard let menu = recentMenu else { return }; menu.removeAllItems()
        for url in recent.visibleURLs(includeWorkspaceFiles: preferences["showWorkspaceRecents"] as? Bool == true) {
            let item = NSMenuItem(title: url.lastPathComponent + " — " + url.deletingLastPathComponent().lastPathComponent, action: #selector(menuCommand(_:)), keyEquivalent: "")
            item.target = self; item.representedObject = url; item.toolTip = url.path
            let kind = url.hasDirectoryPath ? settings.text("文件夹", "Folder") : settings.text("文件", "File")
            item.image = NSImage(systemSymbolName: recentSymbol(for: url), accessibilityDescription: kind)
            menu.addItem(item)
        }
        if menu.items.isEmpty { let item = NSMenuItem(title: settings.text("暂无最近记录", "No recent locations"), action: nil, keyEquivalent: ""); item.isEnabled = false; menu.addItem(item) }
        menu.addItem(.separator())
        add(settings.text("显示从文件夹导航打开的文件", "Show files opened from folders"), key: "", action: "toggleWorkspaceRecents", to: menu)
        menu.items.last?.state = preferences["showWorkspaceRecents"] as? Bool == true ? .on : .off
        add(settings.text("清空最近记录", "Clear Recent"), key: "", action: "clearRecent", to: menu)
    }
    private func recentSymbol(for url: URL) -> String {
        if url.hasDirectoryPath { return "folder" }
        let ext = url.pathExtension.lowercased()
        if ["md", "markdown"].contains(ext) { return "doc.richtext" }
        guard let type = UTType(filenameExtension: ext) else { return "doc" }
        if type.conforms(to: .pdf) { return "doc.text.image" }
        if type.conforms(to: .image) { return "photo" }
        if type.conforms(to: .sourceCode) { return "chevron.left.forwardslash.chevron.right" }
        if type.conforms(to: .spreadsheet) { return "tablecells" }
        if type.conforms(to: .presentation) { return "rectangle.on.rectangle" }
        if type.conforms(to: .text) || ["doc", "docx", "pages"].contains(ext) { return "doc.text" }
        if type.conforms(to: .archive) { return "archivebox" }
        if type.conforms(to: .audiovisualContent) { return "play.rectangle" }
        return "doc"
    }
    private func sendRecentLocations() {
        guard ready else { return }
        let existing = Dictionary(uniqueKeysWithValues: recentIDs.map { ($0.value, $0.key) })
        recentIDs.removeAll()
        let items: [[String: Any]] = recent.visibleURLs(includeWorkspaceFiles: preferences["showWorkspaceRecents"] as? Bool == true).map { url in
            let id = existing[url] ?? UUID().uuidString; recentIDs[id] = url
            return ["id": id, "name": url.lastPathComponent, "path": url.path, "directory": url.hasDirectoryPath]
        }
        emit(["kind": "recentLocations", "items": items])
    }
    private func openRecent(_ url: URL) {
        guard openingRecents.insert(url).inserted else { return }
        Task { @MainActor in
            defer { openingRecents.remove(url) }
            await openLocation(url, fromRecent: true)
        }
    }
    private func recentOpenFailure(_ url: URL) {
        var info = stat()
        let missing = url.withUnsafeFileSystemRepresentation { path -> Bool in
            guard let path, fstatat(AT_FDCWD, path, &info, 0) != 0 else { return false }
            return errno == ENOENT || errno == ENOTDIR
        }
        let name = url.lastPathComponent
        let text = missing
            ? settings.text("找不到“\(name)”。它可能已被移动或删除。", "“\(name)” could not be found. It may have been moved or deleted.")
            : settings.text("无法打开“\(name)”。请检查它是否可访问，再试一次。", "“\(name)” could not be opened. Check that it is accessible, then try again.")
        var payload: [String: Any] = ["kind": "recentOpenFailure", "text": text]
        if missing, let entry = recentIDs.first(where: { $0.value == url }) { payload["entryID"] = entry.key }
        emit(payload)
    }
    private func openLocation(_ url: URL, preview: Bool = false, requestID: String = "", workspaceEntry: (id: String, generation: String, identity: FileIdentity)? = nil, fragment: String? = nil, fromRecent: Bool = false, expectedLink: OpenLinkDestination? = nil) async {
        guard closeRequest == nil, !workspaceMutationExecuting else {
            if !requestID.isEmpty { emit(["kind": "openFailed", "openRequestID": requestID]) }
            notice(settings.text("请等待当前文件操作完成。", "Wait for the current file operation to finish.")); return
        }
        let intendedHome = homeRevision
        opening += 1; defer { opening -= 1 }
        await locationOpenQueue.perform { await self.performOpenLocation(url, preview: preview, requestID: requestID, workspaceEntry: workspaceEntry, fragment: fragment, fromRecent: fromRecent, intendedHome: intendedHome, expectedLink: expectedLink) }
    }
    private func performOpenLocation(_ url: URL, preview: Bool, requestID: String, workspaceEntry: (id: String, generation: String, identity: FileIdentity)?, fragment: String?, fromRecent: Bool, intendedHome: UUID, expectedLink: OpenLinkDestination?) async {
        guard closeRequest == nil else { return }
        do {
            if !requestID.isEmpty && latestWorkspaceRequest != requestID { return }
            guard url.isFileURL, url.host == nil || url.host == "" || url.host == "localhost", url.user == nil, url.password == nil, url.query == nil, url.fragment == nil else { throw FileStoreFailure.invalidURL }
            let values = try url.resourceValues(forKeys: [.isDirectoryKey, .isRegularFileKey, .isPackageKey])
            if values.isDirectory == true && values.isPackage != true {
                guard expectedLink == nil, workspaceEntry == nil else { throw WorkspaceFailure.stale }
                guard !workspaceMutationExecuting else { throw WorkspaceFailure.stale }
                latestWorkspaceRequest = nil
                let snapshot = try await workspace.open(url)
                let root = await workspace.imageRoot()
                if activeImageRoot?.identity != root?.identity || activeImageRoot?.root != root?.root {
                    activeImageRoot = root; refreshImagePolicies()
                }
                detectGit()
                let value = try JSONSerialization.jsonObject(with: JSONEncoder().encode(snapshot))
                recent.note(URL(fileURLWithPath: url.path, isDirectory: true)); updateRecentMenu()
                _ = try await deliver(["kind": "workspace", "workspace": value, "showFolder": intendedHome == homeRevision]); return
            }
            guard values.isRegularFile == true, values.isPackage != true else { throw WorkspaceFailure.unavailable }
            do {
                let loaded = try await store.open(url, expectedIdentity: workspaceEntry?.identity, expectedLink: expectedLink, reportUnsupported: true)
                if let entry = workspaceEntry {
                    do {
                        guard let identity = loaded.document.identity else { throw WorkspaceFailure.stale }
                        try await workspace.verifyFile(entry.id, generation: entry.generation, identity: identity)
                    } catch { if loaded.markdown != nil { try? await store.closeDocument(loaded.document.id) }; throw error }
                }
                if !requestID.isEmpty && (latestWorkspaceRequest != requestID || loaded.document.url?.path != url.standardizedFileURL.resolvingSymlinksInPath().path) {
                    if loaded.markdown != nil { try? await store.closeDocument(loaded.document.id) }; return
                }
                try await register(loaded, preview: preview, openRequestID: requestID, fragment: fragment)
            } catch let unsupported as UnsupportedTextFile {
                if !requestID.isEmpty && latestWorkspaceRequest != requestID { return }
                let existing = unsupportedFiles.first { $0.value == unsupported.url }?.key
                let id = existing ?? UUID().uuidString
                if let entry = workspaceEntry {
                    try await workspace.verifyFile(entry.id, generation: entry.generation, identity: entry.identity)
                }
                guard ExternalLink.matchesFile(unsupported.url, identity: unsupported.identity) else { throw WorkspaceFailure.stale }
                if !requestID.isEmpty && latestWorkspaceRequest != requestID { return }
                unsupportedIdentities[id] = unsupported.identity
                unsupportedFiles[id] = unsupported.url; states[id] = (0, false, false)
                if existing != nil { _ = try await deliver(["kind": "activate", "documentID": id, "openRequestID": requestID]) }
                else { _ = try await deliver(["kind": "load", "documentID": id, "title": unsupported.url.lastPathComponent, "path": unsupported.url.path, "markdown": "", "unsupported": true, "preview": true, "openRequestID": requestID]) }
            }
            recent.note(url, fromWorkspace: workspaceEntry != nil); updateRecentMenu()
        } catch {
            record("locationOpenFailure", error)
            if fromRecent { recentOpenFailure(url); return }
            if !requestID.isEmpty && latestWorkspaceRequest != requestID { return }
            if !requestID.isEmpty { emit(["kind": "openFailed", "openRequestID": requestID]) }
            notice(expectedLink != nil ? linkFailureMessage(error) : settings.text("无法打开文件或文件夹：", "Cannot open file or folder: ") + l(String(describing: error)))
        }
    }
    private func workspaceChildren(_ command: [String: Any]) async {
        do {
            let entries = try await workspace.children(command["folderID"] as! String, generation: command["generation"] as! String, showAll: command["showAll"] as! Bool)
            let value = try JSONSerialization.jsonObject(with: JSONEncoder().encode(entries))
            emit(["kind": "workspaceChildren", "folderID": command["folderID"]!, "generation": command["generation"]!, "requestID": command["requestID"]!, "entries": value])
        } catch { record("workspaceReadFailure", error); emit(["kind": "workspaceChildren", "folderID": command["folderID"]!, "generation": command["generation"]!, "requestID": command["requestID"]!, "entries": [], "error": settings.text("目录不可用或已改变", "Folder unavailable or changed")]) }
    }
    private func workspaceRoute(_ command: [String: Any]) async {
        let id = command["documentID"] as! String
        let generation = command["generation"] as! String
        var reply: [String: Any] = ["kind": "workspaceRoute", "documentID": id, "generation": generation,
                                    "requestID": command["requestID"]!, "outcome": "outside"]
        if let url = documents[id]?.url ?? unsupportedFiles[id],
           let identity = documents[id]?.identity ?? unsupportedIdentities[id] {
            do {
                let route = try await workspace.route(to: WorkspaceFileSelection(url: url, identity: identity),
                                                      generation: generation, showAll: command["showAll"] as! Bool, reveal: command["reveal"] as! Bool)
                reply["route"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(route))
                reply["outcome"] = "success"
            } catch WorkspaceRouteFailure.outside { reply["outcome"] = "outside" }
            catch WorkspaceRouteFailure.filtered { reply["outcome"] = "filtered" }
            catch { reply["outcome"] = "unavailable" }
        }
        emit(reply)
    }
    private func openWorkspaceEntry(_ command: [String: Any]) async {
        let request = command["requestID"] as! String
        do {
            let selection = try await workspace.fileSelection(command["entryID"] as! String, generation: command["generation"] as! String)
            if latestWorkspaceRequest == request { await openLocation(selection.url, preview: true, requestID: request, workspaceEntry: (command["entryID"] as! String, command["generation"] as! String, selection.identity)) }
        } catch { record("workspaceOpenFailure", error); if latestWorkspaceRequest == request { emit(["kind": "openFailed", "openRequestID": request]); notice(settings.text("文件不存在、无权限或链接越界", "File missing, inaccessible or outside the chosen folder")) } }
    }
    private func fileError(_ error: Error) -> String {
        if let failure = error as? FileOperationFailure {
            switch failure {
            case .invalidName: return settings.text("文件名称无效", "Invalid file name")
            case .exists: return settings.text("已有同名文件或文件夹", "An item with that name already exists")
            case .changed: return settings.text("文件或目标目录已改变", "The file or destination folder changed")
            case .unsupported: return settings.text("不支持此文件类型、不同类型的替换或符号链接", "Unsupported file type, replacement across types, or symbolic link")
            case .insideSource: return settings.text("不能将文件夹复制到其自身内部", "A folder cannot be copied into itself")
            case .io(let code): return settings.text("文件操作失败（\(code)）", "File operation failed (\(code))")
            }
        }
        if error is WorkspaceFailure { return settings.text("工作区或目标已变化，操作已停止。", "The workspace or target changed. The operation stopped.") }
        if error as? FileStoreFailure == .targetAlreadyOpen { return settings.text("目标包含打开的文档，请先处理未保存修改或正在进行的任务。", "The target includes open documents. Finish unsaved edits or running tasks first.") }
        return l(String(describing: error))
    }
    private func beginFileOperation(_ id: String) -> Bool {
        guard activeFileOperation == nil, closeRequest == nil, fileRequests.insert(id).inserted else { return false }
        activeFileOperation = id; return true
    }
    private func workspaceCreate(_ command: [String: Any]) async {
        let id = command["requestID"] as! String, generation = command["generation"] as! String
        var receipt: [String: Any] = ["kind": "workspaceCreateReceipt", "requestID": id, "generation": generation, "outcome": "failure"]
        guard beginFileOperation(id) else {
            receipt["error"] = settings.text("请等待当前文件操作完成。", "Wait for the current file operation to finish."); emit(receipt); return
        }
        defer { activeFileOperation = nil; fileRequests.remove(id); emit(receipt) }
        do {
            let entry = try await workspace.createMarkdown(command["folderID"] as! String, generation: generation, name: command["name"] as! String)
            receipt["entry"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(entry))
            receipt["outcome"] = "success"
        } catch { receipt["error"] = fileError(error) }
    }
    private func affectedDocuments(_ target: FileOperationItem) -> Set<String> {
        let paths = documents.compactMap { id, value in value.url.map { (id, $0, value.identity) } } +
            unsupportedFiles.map { ($0.key, $0.value, unsupportedIdentities[$0.key]) }
        return Set(paths.compactMap { id, url, identity in
            if url.path == target.url.path || !target.directory && identity == target.identity { return id }
            guard target.directory else { return nil }
            let prefix = target.url.path == "/" ? "/" : target.url.path + "/"
            if url.path.hasPrefix(prefix) { return id }
            // Also recognize path spelling and case aliases without treating
            // distinct names on a case-sensitive volume as the same folder.
            var parent = url.deletingLastPathComponent()
            while parent.path != "/" {
                if (try? FileOperationItem(parent).identity) == target.identity { return id }
                let next = parent.deletingLastPathComponent()
                if next == parent { break }; parent = next
            }
            return nil
        })
    }
    private func acquireFileLocks(_ ids: Set<String>, operation: String) async throws {
        guard closeRequest == nil, opening == 0, !outputController.busy, !savingDiagram,
              ids.allSatisfy({ id in
                  states[id]?.dirty == false && states[id]?.pending == false && !saving.contains(id) &&
                  !copying.contains(id) && pasteTask?.documentID != id && !reloading.contains(id) && !fileOperationLocks.contains(id)
              }) else { throw FileStoreFailure.targetAlreadyOpen }
        if ids.isEmpty { return }
        let revisions = ids.sorted().compactMap { id in states[id].map { ["documentID": id, "revision": $0.revision] as [String: Any] } }
        fileOperationLocks.formUnion(ids)
        do {
            guard try await deliver(["kind": "fileOperationLock", "operationID": operation, "documents": revisions]) as? Bool == true,
                  revisions.allSatisfy({ states[$0["documentID"] as! String]?.revision == $0["revision"] as? Int }) else { throw FileStoreFailure.targetAlreadyOpen }
        } catch {
            releaseFileLocks(ids, operation: operation); throw error
        }
    }
    private func releaseFileLocks(_ ids: Set<String>, operation: String) {
        fileOperationLocks.subtract(ids)
        emit(["kind": "fileOperationUnlock", "operationID": operation])
        checkExternalDocuments(ids)
    }
    private func confirmation(_ title: String, detail: String, action: String) async -> Bool {
        guard let window, window.attachedSheet == nil, NSApp.modalWindow == nil else { return false }
        let alert = NSAlert(); alert.messageText = title; alert.informativeText = detail
        alert.addButton(withTitle: settings.text("取消", "Cancel")); alert.addButton(withTitle: action).keyEquivalent = ""
        let response: NSApplication.ModalResponse = await withCheckedContinuation { continuation in
            alert.beginSheetModal(for: window) { continuation.resume(returning: $0) }
        }
        return response == .alertSecondButtonReturn
    }
    private func verifyFileOperation(_ item: FileOperationItem, scope: WorkspaceOperation?) async throws {
        if let scope { try await workspace.verifyOperation(scope) }
        else { try item.verify() }
    }
    private func closeFilesForTrash(_ ids: Set<String>, operation: String) async throws {
        if ids.isEmpty { return }
        try await store.closeDocuments(ids.filter { documents[$0] != nil })
        for id in ids {
            rememberClosedPosition(id); pendingPositions[id] = nil
            if let revision = imageRevisions.removeValue(forKey: id) { await ordinaryRemoteImages.discard(revision: revision) }
            temporaryImageAccess[id] = nil; documents[id] = nil; states[id] = nil
            unsupportedFiles[id] = nil; unsupportedIdentities[id] = nil
            keptExternal.remove(id); externalNotices[id] = nil
            await remoteImages.close(id); await images.closeDocument(id)
        }
        refreshDocumentWatches()
        guard try await deliver(["kind": "fileTabsClosed", "operationID": operation, "documentIDs": ids.sorted()]) as? Bool == true else {
            throw FileOperationFailure.changed
        }
    }
    private func fileOperation(_ command: [String: Any], fromWorkspace: Bool) async {
        let operation = command["requestID"] as! String, action = command["action"] as! String
        guard beginFileOperation(operation) else { notice(settings.text("请等待当前文件操作完成。", "Wait for the current file operation to finish.")); return }
        defer { activeFileOperation = nil; fileRequests.remove(operation); workspaceMutationExecuting = false }
        do {
            let scope: WorkspaceOperation?
            let item: FileOperationItem
            if fromWorkspace {
                let resolved = try await workspace.operation(command["entryID"] as! String, generation: command["generation"] as! String, destination: action == "paste")
                scope = resolved; item = resolved.target
            } else {
                scope = nil
                let id = command["documentID"] as! String
                guard let url = documents[id]?.url ?? unsupportedFiles[id], let identity = documents[id]?.identity ?? unsupportedIdentities[id] else { throw FileOperationFailure.changed }
                item = try FileOperationItem(url, expectedIdentity: identity, expectedParent: documents[id]?.parentIdentity)
            }
            switch action {
            case "reveal":
                try await verifyFileOperation(item, scope: scope); FinderReveal.show(item.url)
            case "copyFile", "relative", "absolute":
                try await verifyFileOperation(item, scope: scope)
                clipboardGeneration = UUID()
                let board = NSPasteboard.general
                board.clearContents()
                let written: Bool
                if action == "copyFile" { written = board.writeObjects([item.url as NSURL]) }
                else {
                    var path = item.url.path
                    if action == "relative" {
                        if let root = activeImageRoot?.root.path, path == root { path = "." }
                        else if let root = activeImageRoot?.root.path, path.hasPrefix(root == "/" ? "/" : root + "/") {
                            path = String(path.dropFirst(root == "/" ? 1 : root.count + 1))
                        } else { path = item.url.lastPathComponent }
                    }
                    written = board.setString(path, forType: .string)
                }
                guard written else { throw FileOperationFailure.io(EIO) }
                notice(settings.text("已复制", "Copied"), autoDismiss: true)
            case "rename":
                guard !item.directory, WorkspaceStore.isMarkdown(item.url) else { throw FileOperationFailure.unsupported }
                let name = try FileOperations.markdownName(command["name"] as! String)
                let ids = affectedDocuments(item)
                guard ids.allSatisfy({ documents[$0]?.url?.path == item.url.path }) else { throw FileStoreFailure.targetAlreadyOpen }
                try await acquireFileLocks(ids, operation: operation)
                defer { releaseFileLocks(ids, operation: operation) }
                try await verifyFileOperation(item, scope: scope)
                guard opening == 0, affectedDocuments(item) == ids else { throw FileStoreFailure.targetAlreadyOpen }
                workspaceMutationExecuting = true
                let renamed: URL
                if let id = ids.first {
                    let metadata = try await store.renameDocument(id, item: item, name: name)
                    guard let url = metadata.url else { throw FileOperationFailure.changed }
                    renamed = url; documents[id] = metadata
                    guard try await deliver(["kind": "fileRenamed", "documentID": id, "operationID": operation, "title": metadata.title, "path": url.path]) as? Bool == true else { throw FileOperationFailure.changed }
                    refreshDocumentWatches(); updateWindowTitle()
                    try await images.renameDocument(id, from: item.url, to: url, parentIdentity: metadata.parentIdentity)
                    refreshImagePolicies(id)
                } else if let scope { renamed = try await workspace.rename(scope, name: name).url }
                else { renamed = try await Task.detached { try FileOperations.renameMarkdown(item, to: name).url }.value }
                recent.rename(item.url, to: renamed); updateRecentMenu()
                emit(["kind": "workspaceRefresh"]); notice(settings.text("已重命名", "Renamed"), autoDismiss: true)
            case "trash":
                let ids = affectedDocuments(item)
                guard !ids.contains(where: { states[$0]?.dirty != false || states[$0]?.pending != false || saving.contains($0) || copying.contains($0) || pasteTask?.documentID == $0 }) else { throw FileStoreFailure.targetAlreadyOpen }
                guard item.url.path != activeImageRoot?.root.path,
                      await confirmation(settings.text("移至回收站？", "Move to Trash?"), detail: item.url.path +
                        (ids.isEmpty ? "" : settings.text("\n相关的干净文档标签将先关闭。", "\nRelated clean document tabs will be closed first.")),
                        action: settings.text("移至回收站", "Move to Trash")) else { return }
                let current = affectedDocuments(item)
                guard current == ids else { throw FileStoreFailure.targetAlreadyOpen }
                try await acquireFileLocks(ids, operation: operation)
                defer { releaseFileLocks(ids, operation: operation) }
                try await verifyFileOperation(item, scope: scope)
                guard opening == 0, affectedDocuments(item) == ids else { throw FileStoreFailure.targetAlreadyOpen }
                workspaceMutationExecuting = true
                try await closeFilesForTrash(ids, operation: operation)
                if let scope { try await workspace.trash(scope) }
                else { try await Task.detached { try FileOperations.trash(item) }.value }
                recent.remove([item.url]); updateRecentMenu(); emit(["kind": "workspaceRefresh"])
                notice(settings.text("已移至回收站", "Moved to Trash"), autoDismiss: true)
            case "paste":
                guard let scope else { throw WorkspaceFailure.denied }
                try await pasteWorkspaceFiles(scope, operation: operation)
            default: throw BridgeFailure.malformed
            }
        } catch { notice(fileError(error)); emit(["kind": "workspaceRefresh"]) }
    }
    private func pasteWorkspaceFiles(_ scope: WorkspaceOperation, operation: String) async throws {
        let board = NSPasteboard.general, change = board.changeCount
        let items = board.pasteboardItems ?? []
        let urls = items.compactMap { item -> URL? in
            guard let address = item.string(forType: .fileURL), let url = URL(string: address), url.isFileURL else { return nil }
            return url
        }
        guard change == board.changeCount, !urls.isEmpty, urls.count == items.count, urls.count <= 1024 else {
            notice(settings.text("剪贴板没有可用的文件或文件夹引用。", "The clipboard has no usable file or folder references.")); return
        }
        let batch = WorkspaceFilePaste(store: workspace, scope: scope, conflict: { source, target in
            guard let window = self.window, window.attachedSheet == nil else { return .cancel }
            let alert = NSAlert()
            alert.messageText = self.settings.text("已有同名项目：\(target.url.lastPathComponent)", "An item named \(target.url.lastPathComponent) already exists")
            alert.informativeText = target.url.path + self.settings.text("\n保留两者会自动编号；替换同名文件夹时合并内容。", "\nKeep Both adds a number. Replacing a folder merges its contents.")
            alert.addButton(withTitle: self.settings.text("取消", "Cancel"))
            alert.addButton(withTitle: self.settings.text("保留两者", "Keep Both")).keyEquivalent = ""
            let replace = alert.addButton(withTitle: self.settings.text("替换", "Replace")); replace.keyEquivalent = ""; replace.isEnabled = source.directory == target.directory
            let answer: NSApplication.ModalResponse = await withCheckedContinuation { continuation in alert.beginSheetModal(for: window) { continuation.resume(returning: $0) } }
            return answer == .alertSecondButtonReturn ? .keepBoth : answer == .alertThirdButtonReturn && replace.isEnabled ? .replace : .cancel
        }, remaining: { decision in
            guard let window = self.window, window.attachedSheet == nil else { return .cancel }
            let alert = NSAlert()
            alert.messageText = self.settings.text("将同一冲突策略用于本批次后续冲突？", "Apply the same choice to later conflicts in this batch?")
            alert.informativeText = decision == .keepBoth ? self.settings.text("后续同名项目将保留两者。", "Later conflicts will keep both items.")
                : self.settings.text("后续同名项目将替换，文件夹仍按内容合并。", "Later conflicts will replace items; folders will still merge.")
            alert.addButton(withTitle: self.settings.text("继续使用", "Use Same Choice"))
            alert.addButton(withTitle: self.settings.text("逐项处理", "Decide Individually"))
            alert.addButton(withTitle: self.settings.text("取消本次粘贴", "Cancel Paste"))
            let answer: NSApplication.ModalResponse = await withCheckedContinuation { continuation in alert.beginSheetModal(for: window) { continuation.resume(returning: $0) } }
            return answer == .alertFirstButtonReturn ? .same : answer == .alertSecondButtonReturn ? .individually : .cancel
        }, replace: { source, directory, name, target in
            let ids = self.affectedDocuments(target)
            try await self.acquireFileLocks(ids, operation: operation)
            defer { self.releaseFileLocks(ids, operation: operation) }
            guard self.opening == 0, self.affectedDocuments(target) == ids else { throw FileStoreFailure.targetAlreadyOpen }
            self.workspaceMutationExecuting = true
            defer { self.workspaceMutationExecuting = false }
            _ = try await self.workspace.pasteFile(source, directory: directory, scope: scope, name: name, replacing: target)
        }, describe: { self.fileError($0) })
        let report = await batch.run(urls)
        emit(["kind": "workspaceRefresh"])
        checkExternalDocuments(Set(documents.keys))
        let summary = settings.text("粘贴完成 \(report.completed.count) 项，跳过 \(report.skipped.count) 项，失败 \(report.failures.count) 项。",
                                    "Paste: \(report.completed.count) completed, \(report.skipped.count) skipped, \(report.failures.count) failed.")
        notice(summary + (report.failures.isEmpty ? "" : "\n" + report.failures.prefix(8).joined(separator: "\n")), autoDismiss: report.failures.isEmpty && !report.stopped)
    }
    private func chooseOpen() async {
        guard let window, closeRequest == nil else { return }
        opening += 1; defer { opening -= 1 }
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [UTType(filenameExtension: "md") ?? .plainText, .plainText]
        panel.allowsOtherFileTypes = true; panel.canChooseDirectories = true; panel.canChooseFiles = true; panel.allowsMultipleSelection = true
        let response: NSApplication.ModalResponse = await withCheckedContinuation { continuation in
            panel.beginSheetModal(for: window) { continuation.resume(returning: $0) }
        }
        if response == .OK { for url in panel.urls { await openLocation(url) } }
    }
    private func chooseSave(_ metadata: FileDocumentMetadata) async -> URL? {
        guard let window else { return nil }
        let panel = NSSavePanel()
        panel.allowedContentTypes = [UTType(filenameExtension: "md") ?? .plainText]
        panel.nameFieldStringValue = l("未命名.md"); panel.canCreateDirectories = true; panel.isExtensionHidden = false
        let response: NSApplication.ModalResponse = await withCheckedContinuation { continuation in
            panel.beginSheetModal(for: window) { continuation.resume(returning: $0) }
        }
        return response == .OK ? panel.url : nil // NSSavePanel performs its standard replacement confirmation.
    }

    private func save(_ command: [String: Any]) async {
        let id = command["documentID"] as! String, requestID = command["requestID"] as! String, revision = command["revision"] as! Int
        var receipt: [String: Any] = ["kind": "saveReceipt", "documentID": id, "requestID": requestID, "revision": revision, "outcome": "failure"]
        guard let metadata = documents[id], !saving.contains(id), pasteTask?.documentID != id, !copying.contains(id),
              !reloading.contains(id), !fileOperationLocks.contains(id) else {
            receipt["error"] = settings.text("该文档有未完成的文件/图片操作", "This document has an unfinished file or image operation"); emit(receipt); return
        }
        saving.insert(id); defer { saving.remove(id) }
        do {
            let firstTarget: FirstSaveTarget?
            let targetURL: URL
            if let url = metadata.url { firstTarget = nil; targetURL = url }
            else {
                guard let url = await chooseSave(metadata) else { receipt["outcome"] = "cancelled"; emit(receipt); return }
                let target = FirstSaveTarget(url: url, replacementConfirmed: true)
                let prepared = try await store.prepareFirstTarget(id, target: target)
                targetURL = prepared.url; firstTarget = prepared
            }
            let snapshot = command["snapshot"] as! String
            let references: [String]
            if metadata.isMarkdown && snapshot.contains("markfine-staging/") {
                references = try await evaluate("return globalThis.markfine.stagedReferences(snapshot)", arguments: ["snapshot": snapshot]) as? [String] ?? []
            } else { references = [] }
            let migration = metadata.isMarkdown ? try await images.migrate(id, to: targetURL, parentIdentity: firstTarget?.parentIdentity,
                                                                           references: references) : [:]
            let normalized: String
            if migration.isEmpty { normalized = snapshot }
            else {
                guard let result = try await evaluate("return globalThis.markfine.prepareSnapshot(snapshot, mapping)", arguments: ["snapshot": snapshot, "mapping": migration]) as? String else { throw BridgeFailure.malformed }
                normalized = result
            }
            let request = FileSaveRequest(documentID: id, requestID: requestID, revision: revision, snapshot: normalized)
            let saved = try await store.save(request, firstTarget: firstTarget)
            documents[id] = saved
            refreshDocumentWatches()
            keptExternal.remove(id); externalNotice(id, "")
            receipt["outcome"] = "success"; receipt["title"] = saved.title; receipt["path"] = saved.url?.path ?? ""; receipt["migration"] = migration
            receipt["savedAt"] = Date().timeIntervalSince1970 * 1000
            if saved.isMarkdown, let url = saved.url {
                do {
                    try await images.setURL(id, url: url, parentIdentity: saved.parentIdentity)
                    if metadata.url != saved.url { refreshImagePolicies(id) }
                }
                catch { record("imageContextFailure", error); receipt["error"] = settings.text("正文已保存，但图片预览上下文未更新：", "Document saved, but the image preview context could not be updated: ") + l(String(describing: error)) }
            }
            updateWindowTitle()
        } catch {
            record("documentSaveFailure", error)
            if (error as? PreviewImageFailure) == .directoryChanged {
                receipt["error"] = settings.text("保存目标或文档所在目录已变化或无法访问，正文与暂存图片已保留。",
                                                 "The save destination or document folder has changed or is unavailable. Text and staged images were retained.")
            } else { receipt["error"] = l(String(describing: error)) }
            if let failure = error as? FileStoreFailure {
                if failure == .externalChange || failure == .targetAlreadyOpen {
                    receipt["outcome"] = "conflict"
                    externalNotice(id, settings.text("检测到外部变更。磁盘版本与当前文档存在差异。", "External changes detected. The on-disk version differs from this document."))
                }
                if failure == .commitUnconfirmed { receipt["outcome"] = "unconfirmed" }
            }
        }
        // Clear native slot before delivering a receipt that can enqueue the next real snapshot.
        saving.remove(id)
        emit(receipt)
        checkExternalDocuments([id])
    }

    private func startPaste(_ command: [String: Any]) {
        let id = command["documentID"] as! String, requestID = command["requestID"] as! String
        guard pasteTask == nil, !saving.contains(id), closeRequest == nil, !copying.contains(id),
              !reloading.contains(id), !fileOperationLocks.contains(id) else {
            emit(["kind": "pasteReceipt", "documentID": id, "requestID": requestID, "outcome": "failure", "error": settings.text("请先等待当前保存或图片任务完成", "Wait for the current save or image operation to finish")]); return
        }
        let pasteboard = NSPasteboard.general // Read only in response to a user-initiated paste.
        let changeCount = pasteboard.changeCount
        if documents[id]?.isMarkdown == false {
            let text = pasteboard.string(forType: .string)
            let valid = pasteboard.changeCount == changeCount && text != nil && text!.utf8.count <= TextDocument.maximumBytes
            var receipt: [String: Any] = ["kind": "pasteReceipt", "documentID": id, "requestID": requestID, "outcome": valid ? "success" : "failure"]
            if valid { receipt["text"] = text! } else { receipt["error"] = settings.text("剪贴板没有可用的纯文本，或内容超过文本上限。", "The clipboard has no usable plain text, or the text is too large.") }
            emit(receipt); return
        }
        do {
            let snapshot = try ClipboardReader.read(pasteboard)
            guard pasteboard.changeCount == changeCount else {
                emit(["kind": "pasteReceipt", "documentID": id, "requestID": requestID, "outcome": "failure", "error": settings.text("读取期间剪贴板已变化，请重新粘贴", "The clipboard changed while reading. Please paste again")]); return
            }
            performPaste(command, input: snapshot.input, archive: snapshot.archive, local: false)
        } catch {
            emit(["kind": "pasteReceipt", "documentID": id, "requestID": requestID, "outcome": "failure", "error": l(String(describing: error))])
        }
    }
    private func canDropImages() -> Bool {
        guard ready, !webFailed, let id = activeDocumentID, documents[id]?.isMarkdown == true, !readingEnabled,
              closeRequest == nil, pasteTask == nil, pendingDrop == nil, !saving.contains(id), !copying.contains(id),
              !reloading.contains(id), !fileOperationLocks.contains(id) else { return false }
        return true
    }
    private func prepareDrop(_ inputs: [ClipboardInput], point: CGPoint) -> Bool {
        guard canDropImages(), let id = activeDocumentID else { return false }
        let ticket = UUID().uuidString
        pendingDrop = (ticket, id, inputs)
        enqueueDelivery(["kind": "prepareDrop", "documentID": id, "requestID": ticket, "x": Double(point.x), "y": Double(point.y)]) { [weak self] result in
            guard let self, self.pendingDrop?.id == ticket else { return }
            switch result {
            case .success(let value) where value as? Bool == true: break // Web returns the ticket through dropImages.
            default: self.pendingDrop = nil
            }
        }
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(15))
            if self?.pendingDrop?.id == ticket { self?.pendingDrop = nil }
        }
        return true
    }
    private func startDrop(_ command: [String: Any]) {
        let id = command["documentID"] as! String, requestID = command["requestID"] as! String
        guard let drop = pendingDrop, drop.id == requestID, drop.documentID == id else {
            emit(["kind": "pasteReceipt", "documentID": id, "requestID": requestID, "outcome": "failure"]); return
        }
        pendingDrop = nil
        guard canDropImages(), activeDocumentID == id, states[id]?.revision == command["revision"] as? Int else {
            emit(["kind": "pasteReceipt", "documentID": id, "requestID": requestID, "outcome": "failure",
                  "error": settings.text("拖放位置或文档状态已变化，请重试。", "The drop target or document changed. Please try again.")]); return
        }
        performDrop(command, inputs: drop.inputs, local: false)
    }
    private func performDrop(_ command: [String: Any], inputs: [ClipboardInput], local: Bool) {
        let id = command["documentID"] as! String, requestID = command["requestID"] as! String
        let run = UUID(); pasteRun = run; retryInput = nil; retryDropInputs = inputs; retryCommand = command; pasteAwaitingDecision = false
        let useS3 = !local && imageStorage.destination == "s3"
        pasteUsesS3 = useS3
        let task = Task { @MainActor in
            var receipt: [String: Any] = ["kind": "pasteReceipt", "documentID": id, "requestID": requestID, "outcome": "failure"]
            do {
                var prepared: [ClipboardInput] = [], total = 0
                for input in inputs {
                    let value = try await self.images.prepareClipboardInput(input)
                    guard let data = value.gif ?? value.png ?? value.jpeg ?? value.tiff else { throw ImageStoreFailure.unsupported }
                    total += data.count
                    guard total <= 256 * 1_048_576 else { throw ImageStoreFailure.temporaryLimit }
                    prepared.append(value)
                }
                try Task.checkCancellation()
                guard self.pasteRun == run, self.pasteTask?.id == requestID else { return }
                self.retryDropInputs = prepared
                var references: [String] = []
                for input in prepared {
                    try Task.checkCancellation()
                    let result = useS3 && input.gif == nil ? try await self.remoteImages.upload(input, documentID: id)
                        : try await self.images.paste(input, documentID: id)
                    guard let reference = result.reference else { throw ImageStoreFailure.unsupported }
                    references.append(reference)
                }
                try Task.checkCancellation()
                receipt["outcome"] = "success"; receipt["references"] = references
            } catch is CancellationError { receipt["outcome"] = "cancelled" }
            catch {
                self.record("imagePasteFailure", error)
                receipt["error"] = self.l(String(describing: error))
                if useS3 && (error is S3Failure || error is CredentialFailure) {
                    receipt["error"] = self.settings.text("图片上传未完成，正文未改变。可重试或改为本地存储。", "Image upload did not finish. The document is unchanged. Retry or use local storage.")
                    receipt["canRetry"] = true
                }
            }
            guard self.pasteTask?.id == requestID, self.pasteRun == run else { return }
            if receipt["canRetry"] as? Bool == true { self.pasteAwaitingDecision = true; self.emit(receipt); return }
            self.pasteTask = nil; self.retryDropInputs = nil; self.retryCommand = nil; self.pasteUsesS3 = false
            self.emit(receipt); self.checkExternalDocuments([id])
        }
        pasteTask = (requestID, id, task)
    }
    private func performPaste(_ command: [String: Any], input: ClipboardInput, archive: Data?, local: Bool) {
        let id = command["documentID"] as! String, requestID = command["requestID"] as! String
        let run = UUID(); pasteRun = run; retryInput = input; retryDropInputs = nil; retryCommand = command; pasteAwaitingDecision = false
        // S3's upload contract remains limited to static PNG/JPEG. GIFs stay
        // local so their original animated bytes are preserved.
        let gifInput = input.gif != nil || input.fileURL?.pathExtension.lowercased() == "gif"
        let useS3 = !local && archive == nil && imageStorage.destination == "s3" && !gifInput &&
            (input.png != nil || input.jpeg != nil || input.tiff != nil || input.fileURL != nil)
        pasteUsesS3 = useS3
        let task = Task { @MainActor in
            var receipt: [String: Any] = ["kind": "pasteReceipt", "documentID": id, "requestID": requestID, "outcome": "failure"]
            do {
                let result: ImagePasteResult
                if let archive {
                    let fragment = try ClipboardArchive.decode(archive)
                    let sources = try await self.evaluate("return globalThis.markfine.imageSources(source)", arguments: ["source": fragment.markdown]) as? [String] ?? []
                    var mapping: [String: String] = [:]
                    for resource in fragment.images where sources.contains(resource.source) {
                        mapping[resource.source] = try await self.images.importImage(resource.data, documentID: id)
                    }
                    let text = try await self.evaluate("return globalThis.markfine.replaceImageDestinations(source,mapping)", arguments: ["source": fragment.markdown, "mapping": mapping]) as? String
                    guard let text else { throw BridgeFailure.malformed }; result = ImagePasteResult(reference: nil, text: text)
                } else {
                    let prepared = try await self.images.prepareClipboardInput(input)
                    try Task.checkCancellation()
                    guard self.pasteTask?.id == requestID, self.pasteRun == run else { return }
                    self.retryInput = prepared
                    if useS3 { result = try await self.remoteImages.upload(prepared, documentID: id) }
                    else { result = try await self.images.paste(prepared, documentID: id) }
                }
                try Task.checkCancellation()
                receipt["outcome"] = "success"
                if let reference = result.reference { receipt["reference"] = reference }
                if let text = result.text { receipt["text"] = text }
            } catch is CancellationError { receipt["outcome"] = "cancelled" }
            catch {
                self.record("imagePasteFailure", error)
                if (error as? PreviewImageFailure) == .directoryChanged {
                    receipt["error"] = self.settings.text("文档所在目录已变化或无法访问，请重新打开文档。", "The document folder has changed or is unavailable. Reopen the document.")
                } else if useS3 && (error is S3Failure || error is CredentialFailure) { receipt["error"] = self.settings.text("上传未完成，请检查存储配置、钥匙串授权或网络。", "Upload did not finish. Check the storage configuration, Keychain access or network."); receipt["canRetry"] = true }
                else { receipt["error"] = self.l(String(describing: error)) }
            }
            guard self.pasteTask?.id == requestID, self.pasteRun == run else { return }
            if receipt["canRetry"] as? Bool == true { self.pasteAwaitingDecision = true; self.emit(receipt); return }
            self.pasteTask = nil
            self.retryInput = nil; self.retryCommand = nil; self.pasteUsesS3 = false
            self.emit(receipt)
            self.checkExternalDocuments([id])
        }
        pasteTask = (requestID, id, task)
    }
    private func resolvePaste(_ command: [String: Any]) {
        guard pasteAwaitingDecision, let current = pasteTask, current.id == command["requestID"] as? String, current.documentID == command["documentID"] as? String, let original = retryCommand else { return }
        current.task.cancel()
        let local = command["action"] as? String == "local"
        if let inputs = retryDropInputs { performDrop(original, inputs: inputs, local: local) }
        else if let input = retryInput { performPaste(original, input: input, archive: nil, local: local) }
    }
    private func cancelPaste(id: String, documentID: String) {
        guard let current = pasteTask, current.id == id, current.documentID == documentID else { return }
        pasteRun = UUID(); current.task.cancel(); pasteTask = nil; retryInput = nil; retryDropInputs = nil; retryCommand = nil; pasteUsesS3 = false; pasteAwaitingDecision = false
        emit(["kind": "pasteReceipt", "documentID": documentID, "requestID": id, "outcome": "cancelled"])
    }

    private func readImage(_ reference: String, documentID: String, cachedOnly: Bool = false, forOutput: Bool = false) async throws -> LocalImage {
        guard documents[documentID]?.isMarkdown == true else { throw ImageStoreFailure.denied }
        let prefix = "markfine://app/image/" + documentID + "/"
        if reference.hasPrefix(prefix), let path = String(reference.dropFirst(prefix.count)).removingPercentEncoding { return try await images.read(documentID: documentID, relativePath: path) }
        if let source = EditorScheme.remoteSource(reference, documentID: documentID) {
            if cachedOnly { return try await remoteImages.readCached(documentID: documentID, source: source) }
            return try await remoteImages.read(documentID: documentID, source: source)
        }
        if cachedOnly || forOutput, let url = URL(string: reference), let request = ImagePreviewRequest(url),
           request.documentID == documentID { return try await readPreviewImage(request, cachedOnly: cachedOnly) }
        throw ImageStoreFailure.denied
    }
    private func beginCopy(_ command: [String: Any]) {
        let id = command["documentID"] as! String, ticket = command["requestID"] as! String
        guard !copying.contains(id), !copiedRequests.contains(ticket), pasteTask?.documentID != id, closeRequest == nil, documents[id] != nil,
              !reloading.contains(id), !fileOperationLocks.contains(id) else {
            emit(["kind":"beginCopyReceipt","documentID":id,"requestID":ticket,"outcome":"failure"]); return
        }
        let generation = UUID(); clipboardGeneration = generation; copying.insert(id)
        copiedRequests.append(ticket); if copiedRequests.count > 128 { copiedRequests.removeFirst() }
        copyTickets[ticket] = CopyReservation(documentID: id, generation: generation, changeCount: NSPasteboard.general.changeCount)
        emit(["kind":"beginCopyReceipt","documentID":id,"requestID":ticket,"ticket":ticket,"outcome":"success"])
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(120))
            guard let self, self.copyTickets[ticket]?.documentID == id else { return }
            self.copyTickets[ticket] = nil; self.copying.remove(id)
        }
    }
    private func abortCopy(_ command: [String: Any]) {
        let ticket = command["ticket"] as! String, id = command["documentID"] as! String
        guard copyTickets[ticket]?.documentID == id else { return }; copyTickets[ticket] = nil; copying.remove(id)
    }
    private func copyFragment(_ command: [String: Any]) async {
        let id = command["documentID"] as! String, request = command["requestID"] as! String
        var receipt: [String: Any] = ["kind": "copyReceipt", "documentID": id, "requestID": request, "outcome": "failure"]
        let ticket = command["ticket"] as! String
        guard let reservation = copyTickets[ticket], reservation.documentID == id else { emit(receipt); return }
        copyTickets[ticket] = nil
        defer { copying.remove(id); emit(receipt) }
        do {
            guard !copiedRequests.contains(request), documents[id] != nil, clipboardGeneration == reservation.generation else { throw ImageStoreFailure.denied }
            copiedRequests.append(request); if copiedRequests.count > 128 { copiedRequests.removeFirst() }
            let contents: ClipboardContents
            if let reference = command["resource"] as? String {
                if command["kind"] as? String == "copyImageLink" {
                    let prefix = "markfine://app/image/\(id)/"
                    guard documents[id]?.isMarkdown == true else { throw ImageStoreFailure.denied }
                    let path: String
                    if reference.hasPrefix(prefix), let relative = String(reference.dropFirst(prefix.count)).removingPercentEncoding {
                        path = try await images.absolutePath(documentID: id, relativePath: relative)
                    } else if let url = URL(string: reference), let request = ImagePreviewRequest(url),
                              request.documentID == id, imageRevisions[id] == request.revision {
                        path = try await images.previewPath(documentID: id, source: request.source, workspace: activeImageRoot,
                                                            allowExternal: localImageAllowed(request))
                        guard imageRevisions[id] == request.revision else { throw ImageStoreFailure.denied }
                    } else { throw ImageStoreFailure.denied }
                    contents = ClipboardContents(values: [.string: Data(path.utf8)])
                } else {
                    let image = try await readImage(reference, documentID: id, cachedOnly: true)
                    guard let type = UTType(mimeType: image.mime), type.conforms(to: .image) else { throw ImageStoreFailure.denied }
                    contents = ClipboardContents(values: [NSPasteboard.PasteboardType(type.identifier): image.data])
                }
            } else if let markdown = command["markdown"] as? String {
                if documents[id]?.isMarkdown == false || command["raw"] as? Bool == true { contents = ClipboardContents(values: [.string: Data(markdown.utf8)]) }
                else {
                    let options = ExportOptions(chinese: settings.values["fontChinese"] as? String ?? "PingFangSC-Regular", english: settings.values["fontEnglish"] as? String ?? "PingFangSC-Regular")
                    contents = try await RichClipboard.make(markdown: markdown, snapshot: command["snapshot"] as! [String: Any], options: options) { try await self.readImage($0, documentID: id) }
                }
            } else { throw BridgeFailure.malformed }
            guard documents[id] != nil, clipboardGeneration == reservation.generation, NSPasteboard.general.changeCount == reservation.changeCount else { throw ImageStoreFailure.denied }
            try contents.write(to: .general); receipt["outcome"] = "success"
        } catch { record("clipboardCopyFailure", error); receipt["error"] = settings.text("复制未完成，请检查图片资源或稍后重试。", "Copy did not finish. Check the image resources or try again.") }
    }

    private func closeDocument(_ command: [String: Any]) async {
        let id = command["documentID"] as! String, request = command["requestID"] as! String, revision = command["revision"] as! Int
        var approved = false
        if !saving.contains(id), !reloading.contains(id), !fileOperationLocks.contains(id), !outputController.busy, !savingDiagram, pasteTask?.documentID != id, !copying.contains(id), states[id]?.revision == revision, states[id]?.pending == false {
            do {
                if unsupportedFiles[id] != nil { unsupportedFiles[id] = nil; unsupportedIdentities[id] = nil }
                else { try await store.closeDocument(id); rememberClosedPosition(id) }
                let revision = imageRevisions.removeValue(forKey: id)
                temporaryImageAccess[id] = nil; documents[id] = nil; states[id] = nil; pendingPositions[id] = nil
                keptExternal.remove(id); externalNotices[id] = nil; refreshDocumentWatches()
                if let revision { await ordinaryRemoteImages.discard(revision: revision) }
                await remoteImages.close(id); await images.closeDocument(id)
                approved = true
            }
            catch { record("documentCloseFailure", error); notice(l(String(describing: error))) }
        }
        emit(["kind": "closeReceipt", "documentID": id, "requestID": request, "permitted": approved])
        updateWindowTitle()
    }
    private func requestCloseAll(terminating: Bool) {
        guard ready, opening == 0, activeFileOperation == nil, saving.isEmpty, reloading.isEmpty, fileOperationLocks.isEmpty, pasteTask == nil, copying.isEmpty, !outputController.busy, !savingDiagram else { notice(settings.text("请先等待文件、保存、图片或导出任务完成，再关闭/退出", "Wait for file, save, image or output tasks before closing / quitting")); return }
        if let current = closeRequest { if terminating { closeRequest = (current.id, true) }; return }
        let request = UUID().uuidString; closeRequest = (request, terminating)
        emit(["kind": "hostCommand", "action": "closeAll", "requestID": request])
    }
    private func finishCloseAll(_ command: [String: Any]) async {
        guard let request = closeRequest, request.id == command["requestID"] as? String else { return }
        let items = command["documents"] as! [[String: Any]]
        let ids = items.compactMap { $0["documentID"] as? String }
        var permitted = command["permitted"] as? Bool == true && saving.isEmpty && reloading.isEmpty && fileOperationLocks.isEmpty && pasteTask == nil && copying.isEmpty && opening == 0 &&
            Set(ids) == Set(documents.keys).union(unsupportedFiles.keys) && ids.count == documents.count + unsupportedFiles.count && items.allSatisfy { states[$0["documentID"] as! String]?.revision == $0["revision"] as? Int && states[$0["documentID"] as! String]?.pending == false }
        if permitted {
            do {
                try await store.closeDocuments(ids.filter { documents[$0] != nil })
                for id in ids { rememberClosedPosition(id) }; pendingPositions.removeAll()
                let revisions = Array(imageRevisions.values); imageRevisions.removeAll(); temporaryImageAccess.removeAll()
                for revision in revisions { await ordinaryRemoteImages.discard(revision: revision) }
                await images.finish(); documents.removeAll(); unsupportedFiles.removeAll(); unsupportedIdentities.removeAll(); states.removeAll()
                keptExternal.removeAll(); externalNotices.removeAll(); documentWatcher.stop()
            } catch { record("documentCloseAllFailure", error); permitted = false; notice(l(String(describing: error))) }
        }
        let terminating = closeRequest?.terminating ?? request.terminating
        closeRequest = nil
        if permitted { closeApproved = true }
        emit(["kind": "closeAllReceipt", "requestID": request.id, "permitted": permitted])
        if terminating { NSApp.reply(toApplicationShouldTerminate: permitted) }
        else if permitted { window?.close(); NSApp.terminate(nil) }
    }
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        quitShortcut.cancel()
        quitHint.hide()
        if closeApproved { return true }; requestCloseAll(terminating: false); return false
    }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        quitShortcut.cancel()
        quitHint.hide()
        if closeApproved || (!ready && documents.isEmpty && opening == 0) { return .terminateNow }
        guard opening == 0, saving.isEmpty, pasteTask == nil, copying.isEmpty, !outputController.busy, !savingDiagram else { notice(settings.text("请先等待保存、图片或导出任务完成", "Wait for saving, image processing or document output")); return .terminateCancel }
        requestCloseAll(terminating: true)
        return closeRequest == nil ? .terminateCancel : .terminateLater
    }

    @objc private func quitFromMenu(_ sender: NSMenuItem) {
        // Menus can dispatch equivalents in tracking loops outside local monitors.
        // A mouse click or normal keyboard activation of the menu item still quits.
        if let event = NSApp.currentEvent, QuitShortcut.matches(event) {
            if NSApp.isActive { _ = quitShortcut.handle(event) }
        } else {
            NSApp.terminate(sender)
        }
    }

    @objc private func showAbout(_ sender: NSMenuItem) {
        if let shortCommit = Bundle.main.object(forInfoDictionaryKey: "MarkfineBuildCommitShort") as? String {
            NSApp.orderFrontStandardAboutPanel(options: [.version: shortCommit])
        } else {
            NSApp.orderFrontStandardAboutPanel(sender)
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.webView === webView, message.frameInfo.isMainFrame, message.frameInfo.request.url == EditorScheme.page, message.world == world else {
            fail("rejectedTransport", nil); return
        }
        do {
            let command = try gate.decode(message.body)
            switch command["kind"] as? String {
            case "ready":
                guard !ready else { throw BridgeFailure.malformed }; ready = true
                Task { @MainActor in do { try await initializeEditor() } catch { fail("initializeFailure", error) } }
            case "new": Task { @MainActor in await createDocument() }
            case "open": Task { @MainActor in await chooseOpen() }
            case "openRecent": if let url = recentIDs[command["entryID"] as! String] { openRecent(url) }
            case "home": latestWorkspaceRequest = nil; latestLinkSourceID = nil; homeRevision = UUID(); activeDocumentID = nil; gitRepository = nil; gitRepositoryFingerprint = ""; emit(["kind": "gitState", "available": false]); updateWindowTitle()
            case "removeRecent":
                let ids = command["entryIDs"] as! [String]
                guard ids.allSatisfy({ recentIDs[$0] != nil }) else { throw BridgeFailure.unauthorized }
                recent.remove(ids.compactMap { recentIDs[$0] }); updateRecentMenu()
            case "clearRecent": recent.clear(); updateRecentMenu()
            case "rememberPosition":
                pendingPositions[command["documentID"] as! String] = ReadingPosition(mode: command["mode"] as! String, line: command["line"] as! Int, fraction: command["fraction"] as! Double)
            case "exportDocument": Task { @MainActor in await exportDocument(command) }
            case "diagramResources": Task { @MainActor in await diagramResources(command) }
            case "saveDiagramPNG": Task { @MainActor in await saveDiagramPNG(command) }
            case "diagnostic": record("editor." + (command["event"] as! String))
            case "closeEmptyWindow": if documents.isEmpty && unsupportedFiles.isEmpty && initialLoadFinished { requestCloseAll(terminating: false) }
            case "workspaceChildren": Task { @MainActor in await workspaceChildren(command) }
            case "workspaceCreate": Task { @MainActor in await workspaceCreate(command) }
            case "workspaceOperation": Task { @MainActor in await fileOperation(command, fromWorkspace: true) }
            case "tabOperation": Task { @MainActor in await fileOperation(command, fromWorkspace: false) }
            case "gitOpen": detectGit()
            case "gitOperation": gitOperation(command)
            case "workspaceRoute": Task { @MainActor in await workspaceRoute(command) }
            case "workspaceMetadata": Task { @MainActor in
                var dates: [String: Double] = [:]
                do { dates = try await workspace.modificationDates(command["entryIDs"] as! [String], generation: command["generation"] as! String) }
                catch { record("workspaceMetadataFailure", error) }
                emit(["kind": "workspaceMetadata", "generation": command["generation"]!, "requestID": command["requestID"]!, "dates": dates])
            }
            case "openWorkspaceEntry":
                latestWorkspaceRequest = command["requestID"] as? String; latestLinkSourceID = nil
                Task { @MainActor in await openWorkspaceEntry(command) }
            case "openUnsupported":
                if let url = unsupportedFiles[command["documentID"] as! String] {
                    do {
                        let target = try ExternalLink.destination(url.absoluteString, documentURL: nil)
                        let values = try target.resourceValues(forKeys: [.isRegularFileKey, .contentTypeKey])
                        guard values.isRegularFile == true, values.contentType?.conforms(to: .executable) != true else { throw ExternalLinkFailure.executable }
                        if !NSWorkspace.shared.open(target) { throw ExternalLinkFailure.unavailable }
                    } catch { record("unsupportedOpenRejected", error, level: "warning"); notice(settings.text("无法安全地打开此文件", "This file cannot be opened safely")) }
                }
            case "readingMode": setReadingMode(command["enabled"] as! Bool)
            case "openLink": openLink(command)
            case "openImageSettings": showPreferences(tab: "images")
            case "loadImages":
                let id = command["documentID"] as! String, scope = command["scope"] as! String
                guard id == activeDocumentID, documents[id]?.isMarkdown == true, closeRequest == nil else { return }
                var access = temporaryImageAccess[id] ?? TemporaryImageAccess()
                for source in command["sources"] as! [String] {
                    switch PreviewImageReference(source) {
                    case .local where scope != "remote": if access.local.count < 2048 { access.local.insert(source) }
                    case .remote where scope != "local": if access.remote.count < 2048 { access.remote.insert(source) }
                    default: break
                    }
                }
                temporaryImageAccess[id] = access
                refreshImagePolicies(id)
            case "setPreference":
                let key = command["key"] as! String
                if settings.set(key, command["value"]!) {
                    if key == "language" || key == "focusMode" { configureMenu(); updateWindowTitle() }
                    if key == "showWorkspaceRecents" { updateRecentMenu() }
                    // The editor already applied its own validated change. Do not echo an older zoom snapshot over a live gesture.
                    if ["focusMode", "focusEffect", "focusStrength"].contains(key) { preferencesController.syncFocusControls() }
                    else { updateBackground(); if !["editZoom", "readZoom", "outlineWidth", "leftWidth", "rightWidth"].contains(key) { preferencesController.refresh() } }
                }
            case "save": Task { @MainActor in await save(command) }
            case "refreshDocument":
                Task { @MainActor in await checkExternal(command["documentID"] as! String, manual: true,
                    expectedRevision: command["revision"] as? Int, discard: command["discard"] as? Bool == true) }
            case "keepExternal":
                let id = command["documentID"] as! String
                if externalNotices[id] != nil { keptExternal.insert(id) }
            case "state":
                let id = command["documentID"] as! String, revision = command["revision"] as! Int
                guard revision >= (states[id]?.revision ?? 0) else { throw BridgeFailure.malformed }
                states[id] = (revision, command["dirty"] as! Bool, command["pending"] as! Bool)
                updateWindowTitle()
                detectGit()
            case "activeDocument":
                activeDocumentID = command["documentID"] as? String
                if let linkSource = latestLinkSourceID, linkSource != activeDocumentID {
                    latestWorkspaceRequest = nil; latestLinkSourceID = nil
                }
                updateWindowTitle()
                if let id = activeDocumentID { checkExternalDocuments([id]) }
            case "closeDocument": Task { @MainActor in await closeDocument(command) }
            case "closeAllResult": Task { @MainActor in await finishCloseAll(command) }
            case "paste": startPaste(command)
            case "dropImages": startDrop(command)
            case "resolvePaste": resolvePaste(command)
            case "copyFragment", "copyImage", "copyImageLink": Task { @MainActor in await copyFragment(command) }
            case "beginCopy": beginCopy(command)
            case "abortCopy": abortCopy(command)
            case "cancelPaste":
                cancelPaste(id: command["requestID"] as! String, documentID: command["documentID"] as! String)
            case "loadMermaid":
                if mermaidLoaded { emit(["kind": "mermaidReady"]); return }
                mermaidLoaded = true
                let script = String(decoding: try resources.data("mermaid-runtime.js"), as: UTF8.self)
                webView.evaluateJavaScript(script, in: nil, in: world) { [weak self] result in
                    Task { @MainActor in
                        switch result {
                        case .success: self?.emit(["kind": "mermaidReady"])
                        case .failure(let error): self?.record("diagramRuntimeFailure", error); self?.emit(["kind": "mermaidFailed", "error": String(describing: error)])
                        }
                    }
                }
            default: throw BridgeFailure.malformed
            }
        } catch { fail("rejectedBridgeMessage", error) }
    }

    private func notice(_ text: String, autoDismiss: Bool = false) { emit(["kind": "notice", "text": text, "autoDismiss": autoDismiss]) }
    private func updateWindowTitle() {
        let metadata = activeDocumentID.flatMap { documents[$0] }
        let unsupported = activeDocumentID.flatMap { unsupportedFiles[$0] }
        window?.title = metadata.map { $0.url == nil ? l("未命名") : $0.title } ?? unsupported?.lastPathComponent ?? ""
        window?.representedURL = metadata?.url ?? unsupported
        window?.isDocumentEdited = activeDocumentID.flatMap { states[$0]?.dirty } ?? false
    }
    private func emit(_ fields: [String: Any]) {
        Task { @MainActor in do { _ = try await deliver(fields) } catch { fail("hostDeliveryFailure", error) } }
    }
    private func rememberClosedPosition(_ id: String) {
        if let url = documents[id]?.url, let position = pendingPositions[id] { positions.note(position, for: url) }
    }
    private func exportDocument(_ command: [String: Any]) async {
        let id = command["documentID"] as! String
        guard let window, let metadata = documents[id], closeRequest == nil, pasteTask?.documentID != id, !outputController.busy, !savingDiagram else { return }
        do {
            let mode = command["mode"] as! String
            let result = try await outputController.perform(window: window, documentURL: metadata.url, title: metadata.url == nil ? l("未命名") : metadata.title, printing: command["printing"] as! Bool, lineHeight: settings.lineHeight(reading: mode == "read", source: mode == "source"), confirmed: { await self.notifications.prepare() }, snapshot: {
                guard let snapshot = try await self.evaluate("return await globalThis.markfine.exportSnapshot(id)", arguments: ["id": id]) as? [String: Any] else { throw BridgeFailure.malformed }; return snapshot
            }, image: { reference in
                return try await self.readImage(reference, documentID: id, forOutput: true)
            })
            switch result {
            case .exported(let url, let warning):
                notice(warning ?? settings.text("导出成功：", "Export complete: ") + url.lastPathComponent, autoDismiss: warning == nil)
                await notifications.send(success: true, name: url.lastPathComponent, english: settings.english, fileURL: url, warning: warning)
            case .printed(let warning): if let warning { notice(warning) }
            case .cancelled: break
            }
        } catch {
            record("documentOutputFailure", error)
            notice(settings.text("导出／打印未完成：请检查排版参数、字体、图片或输出位置。", "Export / Print did not finish. Check layout options, fonts, images or the output location.") + " " + String(describing: error))
            if command["printing"] as? Bool == false { await notifications.send(success: false, name: metadata.title, english: settings.english) }
        }
    }
    private func diagramResources(_ command: [String: Any]) async {
        let id = command["documentID"] as! String
        var reply: [String: Any] = ["kind": "diagramReceipt", "requestID": command["requestID"]!, "outcome": "failure"]
        defer { emit(reply) }
        do {
            guard activeDocumentID == id, closeRequest == nil else { return }
            var result: [String: String] = [:], inputBytes = 0, outputBytes = 0
            for reference in command["resources"] as! [String] {
                guard reference.hasPrefix("markfine://app/image/\(id)/") else { throw ImageStoreFailure.denied }
                let local = try await readImage(reference, documentID: id)
                inputBytes += local.data.count
                guard inputBytes <= 32 * 1_048_576 else { throw DocumentExportFailure.tooLarge }
                let image = try await Task.detached { try ExportRaster.png(local.data) }.value
                outputBytes += image.data.count
                guard outputBytes <= 12 * 1_048_576 else { throw DocumentExportFailure.tooLarge }
                result[reference] = "data:image/png;base64," + image.data.base64EncodedString()
            }
            reply["resources"] = result
            reply["outcome"] = "success"
        } catch { record("diagramResourcesFailure", error) }
    }
    private func saveDiagramPNG(_ command: [String: Any]) async {
        let id = command["documentID"] as! String, request = command["requestID"] as! String
        var reply: [String: Any] = ["kind": "diagramReceipt", "requestID": request, "outcome": "failure"]
        defer { emit(reply) }
        guard let window, window.attachedSheet == nil, let document = documents[id], document.isMarkdown,
              activeDocumentID == id, closeRequest == nil, !savingDiagram, !outputController.busy,
              !diagramSaveRequests.contains(request) else { return }
        savingDiagram = true; defer { savingDiagram = false }
        diagramSaveRequests.append(request); if diagramSaveRequests.count > 128 { diagramSaveRequests.removeFirst() }
        do {
            let encoded = command["png"] as! String
            let data = try await Task.detached { () throws -> Data in
                guard let data = Data(base64Encoded: encoded), let image = CGImageSourceCreateWithData(data as CFData, nil),
                      CGImageSourceGetType(image) as String? == UTType.png.identifier, CGImageSourceGetCount(image) == 1,
                      let properties = CGImageSourceCopyPropertiesAtIndex(image, 0, nil) as? [CFString: Any],
                      let width = properties[kCGImagePropertyPixelWidth] as? Int, let height = properties[kCGImagePropertyPixelHeight] as? Int,
                      (1...8192).contains(width), (1...8192).contains(height), width * height <= 16_000_000,
                      CGImageSourceGetStatusAtIndex(image, 0) == .statusComplete else { throw DocumentExportFailure.invalidImage }
                return data
            }.value
            guard window.attachedSheet == nil, activeDocumentID == id else { return }
            let panel = NSSavePanel()
            panel.title = settings.text("保存流程图 PNG", "Save Diagram PNG")
            panel.allowedContentTypes = [.png]
            panel.canCreateDirectories = true
            panel.directoryURL = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
            let name = document.url.map { $0.deletingPathExtension().lastPathComponent } ?? "Mermaid"
            panel.nameFieldStringValue = name + "-diagram.png"
            let response: NSApplication.ModalResponse = await withCheckedContinuation { continuation in
                panel.beginSheetModal(for: window) { continuation.resume(returning: $0) }
            }
            guard response == .OK, let url = panel.url else { reply["outcome"] = "cancelled"; return }
            let target = url.standardizedFileURL.resolvingSymlinksInPath()
            guard url.pathExtension.lowercased() == "png", !documents.values.contains(where: { $0.url?.standardizedFileURL.resolvingSymlinksInPath() == target }) else {
                throw CocoaError(.fileWriteInvalidFileName)
            }
            try await Task.detached { try data.write(to: url, options: .atomic) }.value
            reply["outcome"] = "success"
            let english = settings.english
            Task { [notifications] in
                await notifications.prepare()
                await notifications.sendSavedDiagram(fileURL: url, english: english)
            }
        } catch { record("diagramPNGFailure", error) }
    }
    private func deliver(_ fields: [String: Any]) async throws -> Any {
        try await withCheckedThrowingContinuation { continuation in enqueueDelivery(fields) { continuation.resume(with: $0) } }
    }
    private func enqueueDelivery(_ fields: [String: Any], completion: @escaping @MainActor @Sendable (Result<Any, Error>) -> Void) {
        var payload = fields; payload["protocolVersion"] = 1; payload["sessionID"] = sessionID
        webView.callAsyncJavaScript("return globalThis.markfine.receive(message)", arguments: ["message": payload], in: nil, in: world, completionHandler: completion)
    }
    private func evaluate(_ body: String, arguments: [String: Any], contentWorld: WKContentWorld? = nil) async throws -> Any {
        try await withCheckedThrowingContinuation { continuation in
            webView.callAsyncJavaScript(body, arguments: arguments, in: nil, in: contentWorld ?? world) { continuation.resume(with: $0) }
        }
    }
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        if navigationAction.request.url == EditorScheme.page, navigationAction.targetFrame?.isMainFrame == true, navigationAction.navigationType == .other, !ready { return .allow }
        return .cancel
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) { fail("navigationFailure", error) }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { fail("webProcessTerminated", nil) }
    private func fail(_ event: String, _ error: Error?) {
        record(event, error, level: "critical")
        if event == "webProcessTerminated" || event == "hostDeliveryFailure" { webFailed = true }
        if ready && !webFailed { notice(settings.text("操作未完成，当前编辑请勿关闭：", "Operation incomplete. Keep your current document open: ") + (error.map(String.init(describing:)) ?? event)) }
        else if let window, window.attachedSheet == nil {
            let alert = NSAlert(); alert.messageText = settings.text("编辑器发生异常", "Editor error"); alert.informativeText = settings.text("磁盘文件没有因此被覆盖。尚未保存的内容无法保证恢复，请不要继续覆盖原文件。", "Disk files have not been overwritten. Unsaved changes may not be recoverable. Do not overwrite the original file.") + "\n" + event
            alert.beginSheetModal(for: window)
        }
    }
    private func record(_ event: String, _ error: Error? = nil, level: String = "error") {
        let entry = DiagnosticEvent(event, level: level, error: error)
        if runtime?.record(entry, version: resources.info.version, session: sessionID) != true,
           let data = entry.data(version: resources.info.version, session: sessionID) { FileHandle.standardError.write(data) }
    }
}
