import AppKit

/// Guard only the keyboard shortcut. The application still owns the normal quit flow.
@MainActor
final class QuitShortcut {
    private static let modifiers: NSEvent.ModifierFlags = [.command, .control, .option, .shift]
    private var key: UInt16?
    private var deadline: Task<Void, Never>?
    private let isStillDown: (UInt16) -> Bool
    private let showHint: () -> Void
    private let quit: () -> Void

    init(isStillDown: @escaping (UInt16) -> Bool, showHint: @escaping () -> Void, quit: @escaping () -> Void) {
        self.isStillDown = isStillDown
        self.showHint = showHint
        self.quit = quit
    }

    static func matches(_ event: NSEvent) -> Bool {
        event.type == .keyDown && event.modifierFlags.intersection(modifiers) == .command
            && event.charactersIgnoringModifiers?.lowercased() == "q"
    }

    func handle(_ event: NSEvent) -> NSEvent? {
        switch event.type {
        case .keyDown where Self.matches(event):
            if !event.isARepeat {
                cancel() // A fresh key-down also recovers from a release swallowed by AppKit.
                let keyCode = event.keyCode
                key = keyCode
                deadline = Task { @MainActor [weak self] in
                    do { try await Task.sleep(for: .seconds(1)) } catch { return }
                    guard !Task.isCancelled, let self, self.isStillDown(keyCode) else { return }
                    self.deadline = nil
                    self.quit()
                }
            }
            return nil // Even repeats after a cancelled quit cannot start another hold.
        case .keyUp where key == event.keyCode:
            finish(showHint: true)
            return nil
        case .flagsChanged where event.modifierFlags.intersection(Self.modifiers) != .command:
            finish(showHint: !event.modifierFlags.contains(.command))
        default:
            break
        }
        return event
    }

    func cancel() { finish(showHint: false) }

    private func finish(showHint: Bool) {
        let wasWaiting = deadline != nil
        deadline?.cancel()
        deadline = nil
        key = nil
        if showHint && wasWaiting { self.showHint() }
    }

    static func isHeldInActiveApplication(_ key: UInt16) -> Bool {
        // Confirm the chord at the deadline in case a release is queued or a nested
        // AppKit tracking loop swallowed it. This neither installs a global monitor
        // nor requests input-monitoring permissions.
        NSApp.isActive && NSEvent.modifierFlags.intersection(modifiers) == .command
            && CGEventSource.keyState(.combinedSessionState, key: key)
    }
}

@MainActor
final class QuitShortcutHint {
    private final class HintPanel: NSPanel {
        override var canBecomeKey: Bool { false }
        override var canBecomeMain: Bool { false }
    }

    private var panel: NSPanel?
    private var timeout: Task<Void, Never>?

    func show(_ text: String, above window: NSWindow?) {
        hide()
        guard let screen = window?.screen ?? NSScreen.main else { return }
        let label = NSTextField(labelWithString: text)
        label.font = .systemFont(ofSize: 13, weight: .medium)
        label.textColor = .labelColor
        label.sizeToFit()
        let size = NSSize(width: ceil(label.frame.width) + 32, height: ceil(label.frame.height) + 18)
        let visible = screen.visibleFrame, anchor = window?.frame ?? visible
        let x = min(max(anchor.midX - size.width / 2, visible.minX + 8), visible.maxX - size.width - 8)
        let y = min(max(anchor.maxY - size.height - 64, visible.minY + 8), visible.maxY - size.height - 8)
        let frame = NSRect(origin: NSPoint(x: x, y: y), size: size)
        let panel = HintPanel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.ignoresMouseEvents = true
        panel.hidesOnDeactivate = true
        panel.animationBehavior = .none
        panel.level = .floating
        panel.appearance = window?.effectiveAppearance
        let background = NSVisualEffectView(frame: NSRect(origin: .zero, size: size))
        background.material = .popover
        background.blendingMode = .behindWindow
        background.state = .active
        background.wantsLayer = true
        background.layer?.cornerRadius = 9
        background.layer?.masksToBounds = true
        label.setFrameOrigin(NSPoint(x: (size.width - label.frame.width) / 2, y: (size.height - label.frame.height) / 2))
        background.addSubview(label)
        panel.contentView = background
        self.panel = panel
        panel.orderFront(nil)
        NSAccessibility.post(element: window ?? panel, notification: .announcementRequested,
            userInfo: [.announcement: text, .priority: NSAccessibilityPriorityLevel.low.rawValue])
        timeout = Task { @MainActor [weak self] in
            do { try await Task.sleep(for: .seconds(2)) } catch { return }
            guard !Task.isCancelled else { return }
            self?.hide()
        }
    }

    func hide() {
        timeout?.cancel()
        timeout = nil
        panel?.orderOut(nil)
        panel = nil
    }
}
