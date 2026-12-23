import AppKit
import MarkfineCore

private final class PreferencesPage: NSView {
    override var isFlipped: Bool { true }
}

@MainActor
final class PreferencesController: NSObject, NSComboBoxDataSource, NSComboBoxDelegate, NSWindowDelegate {
    let settings: ApplicationSettings
    var onChange: (() -> Void)?
    var onStorageChange: (() -> Void)?
    var onUpdateChecksChange: (() -> Void)?
    var onImageHelp: (() -> Void)?
    private let storage: S3Settings
    private var tabs: NSTabView?
    private var storageForm: ImageStoragePreferences?
    private var panel: NSPanel?
    private var fonts: [(title: String, value: String)] = []
    private var filteredFonts: [String: [(title: String, value: String)]] = [:]
    private var spacingFields: [String: NSTextField] = [:]
    private var recentLimitField: NSTextField?
    private var focusCheckbox: NSButton?
    private var focusEffectPopup: NSPopUpButton?
    private var focusStrengthSlider: NSSlider?
    private var focusStrengthLabel: NSTextField?
    init(settings: ApplicationSettings, storage: S3Settings = S3Settings(vault: KeychainVault())) { self.settings = settings; self.storage = storage }
    func show(tab: String? = nil) {
        if panel == nil {
            panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 640, height: 720), styleMask: [.titled, .closable], backing: .buffered, defer: false)
            panel!.delegate = self
            panel!.isReleasedWhenClosed = false; panel!.center()
        }
        rebuild()
        if let tab { tabs?.selectTabViewItem(withIdentifier: tab) }
        panel!.makeKeyAndOrderFront(nil)
    }
    func refresh() { if panel?.isVisible == true { rebuild() } }
    func windowWillClose(_ notification: Notification) { storageForm?.clearSecrets() }
    func closeIfKey() -> Bool {
        guard let panel, panel.isKeyWindow || panel.attachedSheet?.isKeyWindow == true else { return false }
        if let sheet = panel.attachedSheet { panel.endSheet(sheet, returnCode: .cancel) } else { panel.performClose(nil) }; return true
    }
    private func rebuild() {
        guard let panel else { return }
        panel.title = settings.text("首选项", "Preferences")
        panel.contentView = makeContent()
    }
    func makeContent() -> NSTabView {
        let selected = tabs?.selectedTabViewItem?.identifier ?? "general"
        storageForm?.clearSecrets()
        let tabs = NSTabView(); self.tabs = tabs
        func page(_ id: String, _ zh: String, _ en: String) -> NSStackView {
            let item = NSTabViewItem(identifier: id); item.label = settings.text(zh, en)
            let scroll = NSScrollView(); scroll.hasVerticalScroller = true; scroll.autohidesScrollers = true; item.view = scroll; tabs.addTabViewItem(item)
            let content = PreferencesPage(); scroll.documentView = content; content.translatesAutoresizingMaskIntoConstraints = false; content.widthAnchor.constraint(equalTo: scroll.contentView.widthAnchor).isActive = true
            let stack = NSStackView(); stack.orientation = .vertical; stack.alignment = .leading; stack.spacing = 14; stack.translatesAutoresizingMaskIntoConstraints = false; content.addSubview(stack)
            NSLayoutConstraint.activate([stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 24), stack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -24), stack.topAnchor.constraint(equalTo: content.topAnchor, constant: 26), stack.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -26)])
            return stack
        }
        let general = page("general", "通用", "General"), editing = page("editing", "编辑与导航", "Editing & Navigation"), appearance = page("appearance", "外观", "Appearance"), images = page("images", "图片与存储", "Images & Storage")
        var stack = general
        let values = settings.values
        @discardableResult func popup(_ zh: String, _ en: String, key: String, choices: [(String, String)]) -> NSPopUpButton {
            let row = NSStackView(); row.orientation = .horizontal; row.spacing = 14
            let label = NSTextField(labelWithString: settings.text(zh, en)); label.widthAnchor.constraint(equalToConstant: 130).isActive = true
            let control = NSPopUpButton(); control.identifier = NSUserInterfaceItemIdentifier(key); control.target = self; control.action = #selector(changePopup(_:))
            for (title, value) in choices { control.addItem(withTitle: title); control.lastItem?.representedObject = value }
            if let selected = choices.firstIndex(where: { $0.1 == values[key] as? String }) { control.selectItem(at: selected) }
            control.widthAnchor.constraint(equalToConstant: 310).isActive = true; row.addArrangedSubview(label); row.addArrangedSubview(control); stack.addArrangedSubview(row)
            return control
        }
        popup("界面语言", "Language", key: "language", choices: [(settings.text("跟随系统", "System"), "system"), ("简体中文", "zh-Hans"), ("English", "en")])
        popup("时间显示", "Time zone", key: "timeZone", choices: [(settings.text("本地时间（跟随系统）", "Local (system time zone)"), "local"), ("UTC", "UTC")])
        stack = appearance
        popup("界面外观", "Appearance", key: "appearance", choices: [(settings.text("跟随系统（默认）", "System (default)"), "system"), (settings.text("浅色", "Light"), "light"), (settings.text("深色", "Dark"), "dark")])
        let families = NSFontManager.shared.availableFontFamilies.sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending }
        fonts = [(settings.text("苹方（默认）", "PingFang (default)"), "PingFangSC-Regular")] + families.filter { $0 != "PingFang SC" }.compactMap { family in
            NSFont(name: family, size: 17).map { (family, $0.fontName) }
        }
        for (zh, en, key) in [("中文字体", "Chinese font", "fontChinese"), ("英文字体", "English font", "fontEnglish")] {
            let row = NSStackView(); row.orientation = .horizontal; row.spacing = 14
            let label = NSTextField(labelWithString: settings.text(zh, en)); label.widthAnchor.constraint(equalToConstant: 130).isActive = true
            let combo = NSComboBox(); combo.identifier = NSUserInterfaceItemIdentifier(key); combo.usesDataSource = true; combo.dataSource = self; combo.delegate = self
            combo.numberOfVisibleItems = 12; combo.completes = false; combo.placeholderString = settings.text("输入字体关键字查找", "Search fonts by keyword")
            combo.widthAnchor.constraint(equalToConstant: 310).isActive = true; filteredFonts[key] = fonts
            combo.stringValue = fonts.first { $0.value == values[key] as? String }?.title ?? settings.text("苹方（默认）", "PingFang (default)")
            row.addArrangedSubview(label); row.addArrangedSubview(combo); stack.addArrangedSubview(row)
        }
        let themes = [(settings.text("纯白", "Pure white"), "white"), (settings.text("纸质效果", "Paper"), "paper"), (settings.text("牛皮纸效果", "Kraft paper"), "kraft"), (settings.text("护眼效果", "Soft green"), "eye")]
        popup("编辑页面", "Editing theme", key: "editTheme", choices: themes)
        popup("阅读页面", "Reading theme", key: "readTheme", choices: themes)
        spacingFields.removeAll()
        for (zh, en, key) in [("编辑行间距", "Editing spacing", "editLineSpacing"), ("阅读行间距", "Reading spacing", "readLineSpacing")] {
            let row = NSStackView(); row.orientation = .horizontal; row.spacing = 10
            let label = NSTextField(labelWithString: settings.text(zh, en)); label.widthAnchor.constraint(equalToConstant: 130).isActive = true
            let preset = NSPopUpButton(); preset.identifier = NSUserInterfaceItemIdentifier(key); preset.target = self; preset.action = #selector(changeSpacing(_:))
            let value = values[key] as? Double ?? 1.3
            for (zh, en, multiplier) in [("紧凑 · 1×", "Compact · 1×", 1.0), ("默认 · 1.3×", "Default · 1.3×", 1.3), ("宽松 · 1.5×", "Relaxed · 1.5×", 1.5), ("自定义", "Custom", 0.0)] {
                preset.addItem(withTitle: settings.text(zh, en)); preset.lastItem?.representedObject = multiplier
            }
            preset.selectItem(at: [1.0, 1.3, 1.5].firstIndex(of: value) ?? 3); preset.widthAnchor.constraint(equalToConstant: 160).isActive = true
            let field = NSTextField(string: String(format: "%g", value)); field.identifier = NSUserInterfaceItemIdentifier(key); field.target = self; field.action = #selector(changeSpacingValue(_:)); field.delegate = self
            field.widthAnchor.constraint(equalToConstant: 65).isActive = true; field.isEnabled = preset.indexOfSelectedItem == 3; spacingFields[key] = field
            row.addArrangedSubview(label); row.addArrangedSubview(preset); row.addArrangedSubview(field); row.addArrangedSubview(NSTextField(labelWithString: "×")); stack.addArrangedSubview(row)
        }
        for field in spacingFields.values { field.toolTip = settings.text("相对紧凑行距，范围 0.75–2.5 倍。", "Relative to compact spacing, from 0.75× to 2.5×.") }
        stack = editing
        popup("文档目录位置", "Outline position", key: "outlineSide", choices: [(settings.text("左侧", "Left"), "left"), (settings.text("右侧", "Right"), "right")])
        popup("文件夹导航位置", "Folder position", key: "filesSide", choices: [(settings.text("左侧", "Left"), "left"), (settings.text("右侧", "Right"), "right")])
        for (zh, en, key) in [("开启快捷键提示", "Show shortcut hints", "shortcutHints"), ("专注编辑", "Focus editing", "focusMode"), ("显示源文档行号", "Show source line numbers", "lineNumbers"), ("最近记录显示从文件夹导航打开的文件", "Show files opened from folders in recent locations", "showWorkspaceRecents")] {
            let button = NSButton(checkboxWithTitle: settings.text(zh, en), target: self, action: #selector(changeCheckbox(_:)))
            button.identifier = NSUserInterfaceItemIdentifier(key); button.state = values[key] as? Bool == true ? .on : .off; stack.addArrangedSubview(button)
            if key == "focusMode" {
                focusCheckbox = button
                focusEffectPopup = popup("专注效果", "Focus effect", key: "focusEffect", choices: [
                    (settings.text("经典置灰", "Classic dimming"), "classic"),
                    (settings.text("渐进柔焦", "Progressive blur"), "frosted")
                ])
                let row = NSStackView(); row.orientation = .horizontal; row.spacing = 14
                let label = NSTextField(labelWithString: settings.text("柔焦强度", "Blur strength"))
                label.widthAnchor.constraint(equalToConstant: 130).isActive = true
                let slider = NSSlider(value: Double(values["focusStrength"] as? Int ?? 50), minValue: 0, maxValue: 100, target: self, action: #selector(changeFocusStrength(_:)))
                slider.identifier = NSUserInterfaceItemIdentifier("focusStrength"); slider.isContinuous = true
                slider.setAccessibilityLabel(settings.text("柔焦强度", "Blur strength"))
                slider.widthAnchor.constraint(equalToConstant: 250).isActive = true
                let strength = NSTextField(labelWithString: "50"); strength.widthAnchor.constraint(equalToConstant: 35).isActive = true
                focusStrengthSlider = slider; focusStrengthLabel = strength
                row.addArrangedSubview(label); row.addArrangedSubview(slider); row.addArrangedSubview(strength); stack.addArrangedSubview(row)
                syncFocusControls()
            }
        }
        let linkSuffix = NSButton(checkboxWithTitle: settings.text("尝试补全本地链接的文件后缀", "Match local links with omitted file extensions"),
                                  target: self, action: #selector(changeLinkSuffix(_:)))
        linkSuffix.state = settings.completeLocalLinkSuffix ? .on : .off
        linkSuffix.toolTip = settings.text("主动打开链接时，仅在指定目录内有唯一同名文件才尝试打开。", "On link activation, open a match only if its name is unique in the linked folder.")
        stack.addArrangedSubview(linkSuffix)
        let recentRow = NSStackView(); recentRow.orientation = .horizontal; recentRow.spacing = 10
        let recentLabel = NSTextField(labelWithString: settings.text("最近记录上限", "Recent locations limit")); recentLabel.widthAnchor.constraint(equalToConstant: 130).isActive = true
        let recentField = NSTextField(string: String(values["recentLimit"] as? Int ?? 20)); recentLimitField = recentField
        recentField.identifier = NSUserInterfaceItemIdentifier("recentLimit"); recentField.target = self; recentField.action = #selector(changeRecentLimit(_:)); recentField.delegate = self
        recentField.widthAnchor.constraint(equalToConstant: 65).isActive = true
        recentRow.addArrangedSubview(recentLabel); recentRow.addArrangedSubview(recentField)
        recentRow.addArrangedSubview(NSTextField(labelWithString: settings.text("条（0–1000，0 不记录）", "(0–1000; 0 disables history)"))); stack.addArrangedSubview(recentRow)
        let recentNote = NSTextField(wrappingLabelWithString: settings.text("输入后按回车确认。调低上限会移除较早的超额记录，不删除文件。", "Press Return to apply. Lowering the limit removes older excess records, not files."))
        recentNote.font = .systemFont(ofSize: 11); recentNote.textColor = .secondaryLabelColor; stack.addArrangedSubview(recentNote)
        let imageHeading = NSTextField(labelWithString: settings.text("图片加载", "Image loading"))
        imageHeading.font = .systemFont(ofSize: NSFont.systemFontSize, weight: .semibold)
        images.addArrangedSubview(imageHeading)
        let localImages = NSButton(checkboxWithTitle: settings.text("自动加载范围外的本地图片", "Automatically load local images outside the allowed folders"), target: self, action: #selector(changeImageLoading(_:)))
        localImages.identifier = NSUserInterfaceItemIdentifier("local")
        localImages.state = settings.externalLocalImages ? .on : .off
        images.addArrangedSubview(localImages)
        let localNote = NSTextField(wrappingLabelWithString: settings.text(
            "关闭：只加载文档目录或同一已打开文件夹内的图片。开启：文档可显示它引用的其他本机图片，仍受 macOS 权限限制。",
            "Off: Load images in the document’s folder or the same open folder. On: Documents can display other local images they reference, subject to macOS permissions."))
        localNote.font = .systemFont(ofSize: 11); localNote.textColor = .secondaryLabelColor
        localNote.widthAnchor.constraint(lessThanOrEqualToConstant: 530).isActive = true; images.addArrangedSubview(localNote)
        let remoteImages = NSButton(checkboxWithTitle: settings.text("自动加载远程图片", "Automatically load remote images"), target: self, action: #selector(changeImageLoading(_:)))
        remoteImages.identifier = NSUserInterfaceItemIdentifier("remote")
        remoteImages.state = settings.remoteImages ? .on : .off
        images.addArrangedSubview(remoteImages)
        let remoteNote = NSTextField(wrappingLabelWithString: settings.text(
            "关闭：不请求普通远程图片。开启：自动请求支持的 HTTPS 图片，服务器可能获知你的 IP 地址和访问时间。",
            "Off: Do not request ordinary remote images. On: Automatically request supported HTTPS images; image servers may see your IP address and access time."))
        remoteNote.font = .systemFont(ofSize: 11); remoteNote.textColor = .secondaryLabelColor
        remoteNote.widthAnchor.constraint(lessThanOrEqualToConstant: 530).isActive = true; images.addArrangedSubview(remoteNote)
        let imageHelp = NSButton(title: settings.text("了解图片加载策略…", "About Image Loading…"), target: self, action: #selector(showImageHelp(_:)))
        imageHelp.bezelStyle = .rounded; images.addArrangedSubview(imageHelp)
        let form = ImageStoragePreferences(storage: storage, settings: settings); storageForm = form; form.onChange = { [weak self] in self?.onStorageChange?() }; images.addArrangedSubview(form.makeView())
        stack = general
        let updates = NSButton(checkboxWithTitle: settings.text("自动检查更新", "Check for updates automatically"), target: self, action: #selector(changeUpdateChecks(_:)))
        updates.state = settings.automaticUpdateChecks ? .on : .off; stack.addArrangedSubview(updates)
        let updateNote = NSTextField(wrappingLabelWithString: settings.text(
            "开启后，有新版本时会提醒你，不会自动下载或安装。",
            "When enabled, Markfine notifies you about new versions without automatically downloading or installing them."))
        updateNote.font = .systemFont(ofSize: 11); updateNote.textColor = .secondaryLabelColor; stack.addArrangedSubview(updateNote)
        let restore = NSButton(title: settings.text("恢复默认设置…", "Restore Defaults…"), target: self, action: #selector(restoreDefaults))
        restore.bezelStyle = .rounded; stack.addArrangedSubview(restore)
        tabs.selectTabViewItem(withIdentifier: selected)
        return tabs
    }
    @objc private func changeSpacing(_ sender: NSPopUpButton) {
        guard let key = sender.identifier?.rawValue, let value = sender.selectedItem?.representedObject as? Double, let field = spacingFields[key] else { return }
        field.isEnabled = value == 0
        if value == 0 { panel?.makeFirstResponder(field); field.selectText(nil) }
        else if settings.set(key, value) { field.stringValue = String(format: "%g", value); onChange?() }
    }
    @objc private func changeSpacingValue(_ sender: NSTextField) {
        guard let key = sender.identifier?.rawValue else { return }
        if let value = Double(sender.stringValue.replacingOccurrences(of: ",", with: ".")), settings.set(key, value) { onChange?() }
        sender.stringValue = String(format: "%g", settings.values[key] as? Double ?? 1.3)
    }
    @objc private func changeRecentLimit(_ sender: NSTextField) {
        if let value = Int(sender.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)), settings.set("recentLimit", value) { onChange?() }
        sender.stringValue = String(settings.values["recentLimit"] as? Int ?? 20)
    }
    @objc private func changePopup(_ sender: NSPopUpButton) {
        guard let key = sender.identifier?.rawValue, let value = sender.selectedItem?.representedObject as? String, settings.set(key, value) else { return }
        if key == "focusEffect" { syncFocusControls() }
        onChange?(); if key == "language" { rebuild() }
    }
    @objc private func changeCheckbox(_ sender: NSButton) {
        guard let key = sender.identifier?.rawValue, settings.set(key, sender.state == .on) else { return }
        if key == "focusMode" { syncFocusControls() }
        onChange?()
    }
    func syncFocusControls() {
        let values = settings.values
        let enabled = values["focusMode"] as? Bool == true
        let frosted = values["focusEffect"] as? String == "frosted"
        let strength = values["focusStrength"] as? Int ?? 50
        focusCheckbox?.state = enabled ? .on : .off
        focusEffectPopup?.selectItem(at: frosted ? 1 : 0)
        focusEffectPopup?.isEnabled = enabled
        focusStrengthSlider?.integerValue = strength
        focusStrengthSlider?.isEnabled = enabled && frosted
        focusStrengthLabel?.stringValue = String(strength)
        focusStrengthLabel?.textColor = enabled && frosted ? .labelColor : .secondaryLabelColor
    }
    @objc private func changeFocusStrength(_ sender: NSSlider) {
        guard settings.set("focusStrength", Int(sender.doubleValue.rounded())) else { return }
        syncFocusControls(); onChange?()
    }
    @objc private func changeLinkSuffix(_ sender: NSButton) {
        settings.completeLocalLinkSuffix = sender.state == .on
    }
    @objc private func changeImageLoading(_ sender: NSButton) {
        guard let id = sender.identifier?.rawValue, id == "local" || id == "remote" else { return }
        let local = id == "local"
        func apply(_ value: Bool) {
            if local { settings.externalLocalImages = value } else { settings.remoteImages = value }
            sender.state = value ? .on : .off
            onChange?()
        }
        if sender.state != .on { apply(false); return }
        sender.state = .off
        guard let panel, panel.attachedSheet == nil else { return }
        let alert = NSAlert()
        alert.messageText = local ? settings.text("自动加载范围外的本地图片？", "Automatically load other local images?")
            : settings.text("自动加载远程图片？", "Automatically load remote images?")
        alert.informativeText = local
            ? settings.text("开启后，别人分享的文档也能显示它所引用的本机图片。不扫描目录，不上传图片。", "Documents shared by others can display images they reference on this Mac. No folders are scanned and no images are uploaded.")
            : settings.text("文档中的 HTTPS 图片可能让图片服务器知道你的 IP 地址和访问时间，也可能用于追踪。", "HTTPS image links may reveal your IP address and access time to their servers and may be used for tracking.")
        alert.addButton(withTitle: settings.text("取消", "Cancel"))
        alert.addButton(withTitle: settings.text("开启", "Turn On")).keyEquivalent = ""
        alert.beginSheetModal(for: panel) { response in if response == .alertSecondButtonReturn { apply(true) } }
    }
    @objc private func showImageHelp(_ sender: NSButton) { onImageHelp?() }
    @objc private func changeUpdateChecks(_ sender: NSButton) {
        settings.automaticUpdateChecks = sender.state == .on
        onUpdateChecksChange?()
    }
    func numberOfItems(in comboBox: NSComboBox) -> Int { filteredFonts[comboBox.identifier?.rawValue ?? ""]?.count ?? 0 }
    func comboBox(_ comboBox: NSComboBox, objectValueForItemAt index: Int) -> Any? {
        guard let list = filteredFonts[comboBox.identifier?.rawValue ?? ""], list.indices.contains(index) else { return nil }; return list[index].title
    }
    func controlTextDidChange(_ notification: Notification) {
        guard let combo = notification.object as? NSComboBox, let key = combo.identifier?.rawValue else { return }
        let query = combo.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        filteredFonts[key] = query.isEmpty ? fonts : fonts.filter { $0.title.localizedCaseInsensitiveContains(query) || $0.value.localizedCaseInsensitiveContains(query) }
        combo.reloadData()
    }
    func comboBoxSelectionDidChange(_ notification: Notification) {
        guard let combo = notification.object as? NSComboBox, let key = combo.identifier?.rawValue, let list = filteredFonts[key], list.indices.contains(combo.indexOfSelectedItem) else { return }
        let font = list[combo.indexOfSelectedItem]; combo.stringValue = font.title
        if settings.values[key] as? String != font.value, settings.set(key, font.value) { onChange?() }
    }
    func controlTextDidEndEditing(_ notification: Notification) {
        if let field = notification.object as? NSTextField, field === recentLimitField { changeRecentLimit(field); return }
        if let field = notification.object as? NSTextField, !(field is NSComboBox), spacingFields[field.identifier?.rawValue ?? ""] === field { changeSpacingValue(field); return }
        guard let combo = notification.object as? NSComboBox, let key = combo.identifier?.rawValue else { return }
        if let font = fonts.first(where: { $0.title.caseInsensitiveCompare(combo.stringValue) == .orderedSame || $0.value.caseInsensitiveCompare(combo.stringValue) == .orderedSame }), settings.set(key, font.value) { onChange?() }
        combo.stringValue = fonts.first { $0.value == settings.values[key] as? String }?.title ?? "PingFang"
        filteredFonts[key] = fonts; combo.reloadData()
    }
    @objc private func restoreDefaults() {
        guard let panel else { return }
        let alert = NSAlert(); alert.messageText = settings.text("恢复默认偏好设置？", "Restore default preferences?")
        alert.informativeText = settings.text("恢复默认偏好，并清除记住的 PDF／Word 导出配置。最近记录上限恢复为20条，超额的旧记录会移除。文档、附件和S3凭据保留。", "Restore default preferences and clear saved PDF / Word export layouts. The recent limit returns to 20, removing older excess records. Documents, attachments and S3 credentials are kept.")
        alert.addButton(withTitle: settings.text("恢复默认", "Restore Defaults")); alert.addButton(withTitle: settings.text("取消", "Cancel"))
        alert.beginSheetModal(for: panel) { [weak self] response in
            guard response == .alertFirstButtonReturn, let self else { return }; self.settings.reset(); self.storage.useLocal(); self.onStorageChange?(); self.onChange?(); self.rebuild()
        }
    }
}
