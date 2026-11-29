import AppKit

/// Guard only the keyboard shortcut. The application still owns the normal quit flow.
@MainActor
final class QuitShortcut {
    private static let modifiers: NSEvent.ModifierFlags = [.command, .control, .option, .shift]
    private var key: UInt16?
    private var deadline: Timer?
    private let showHint: () -> Void
    private let quit: () -> Void

    init(showHint: @escaping () -> Void, quit: @escaping () -> Void) {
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
                cancel()
                key = event.keyCode
                // Use the foreground app's own down/up events rather than querying
                // a separate system keyboard state. Do not fire during menu tracking.
                let timer = Timer(timeInterval: 0.5, repeats: false) { [weak self] timer in
                    MainActor.assumeIsolated { self?.holdElapsed(timer) }
                }
                deadline = timer
                RunLoop.main.add(timer, forMode: .default)
            }
            return nil // Even repeats after a cancelled quit cannot start another hold.
        case .keyUp where key == event.keyCode:
            finish(showHint: true)
            return nil
        case .flagsChanged where event.modifierFlags.intersection(Self.modifiers) != .command:
            finish(showHint: !event.modifierFlags.contains(.command))
        case .leftMouseDown, .rightMouseDown, .otherMouseDown:
            cancel() // Resume interacting with the app, including the native close button.
        default:
            break
        }
        return event
    }

    func cancel() { finish(showHint: false) }

    private func holdElapsed(_ timer: Timer) {
        guard deadline === timer else { return }
        deadline = nil
        quit()
    }

    private func finish(showHint: Bool) {
        let wasWaiting = deadline != nil
        deadline?.invalidate()
        deadline = nil
        key = nil
        if showHint && wasWaiting { self.showHint() }
    }
}

@MainActor
final class QuitShortcutHint {
    private final class PassthroughView: NSVisualEffectView {
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }

    private var overlay: NSView?
    private var timeout: Timer?

    func show(_ text: String, in content: NSView) {
        hide()
        let label = NSTextField(labelWithString: text)
        label.font = .systemFont(ofSize: 13, weight: .medium)
        label.textColor = .labelColor
        label.translatesAutoresizingMaskIntoConstraints = false
        // Keep the hint inside the existing window so it cannot change key
        // window, first responder, title-bar controls or mouse routing.
        let background = PassthroughView()
        background.translatesAutoresizingMaskIntoConstraints = false
        background.material = .popover
        background.blendingMode = .withinWindow
        background.state = .active
        background.wantsLayer = true
        background.layer?.cornerRadius = 9
        background.layer?.masksToBounds = true
        background.addSubview(label)
        content.addSubview(background, positioned: .above, relativeTo: nil)
        NSLayoutConstraint.activate([
            background.centerXAnchor.constraint(equalTo: content.centerXAnchor),
            background.topAnchor.constraint(equalTo: content.topAnchor, constant: 18),
            label.leadingAnchor.constraint(equalTo: background.leadingAnchor, constant: 16),
            label.trailingAnchor.constraint(equalTo: background.trailingAnchor, constant: -16),
            label.topAnchor.constraint(equalTo: background.topAnchor, constant: 9),
            label.bottomAnchor.constraint(equalTo: background.bottomAnchor, constant: -9)
        ])
        overlay = background
        if let window = content.window, window.isKeyWindow {
            NSAccessibility.post(element: window, notification: .announcementRequested,
                userInfo: [.announcement: text, .priority: NSAccessibilityPriorityLevel.low.rawValue])
        }
        let timer = Timer(timeInterval: 2, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.hide() }
        }
        timeout = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    func hide() {
        timeout?.invalidate()
        timeout = nil
        overlay?.removeFromSuperview()
        overlay = nil
    }
}
