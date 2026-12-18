import AppKit
import MarkfineCore

@MainActor
enum UpdateNotesAlert {
    static func make(release: PublishedRelease, installed: String, english: Bool) -> NSAlert {
        let alert = NSAlert()
        let latest = release.version.number
        alert.messageText = english ? "Markfine update available" : "Markfine 有新版本"
        let versions = english
            ? "Installed version: \(installed)\nLatest version: \(latest)"
            : "当前版本：\(installed)\n最新版本：\(latest)"
        if let notes = release.notes {
            let scroll = NSTextView.scrollableTextView()
            scroll.setFrameSize(NSSize(width: 470, height: 260))
            scroll.borderType = .bezelBorder
            scroll.hasVerticalScroller = true
            scroll.hasHorizontalScroller = false
            scroll.autohidesScrollers = true
            if let text = scroll.documentView as? NSTextView {
                text.isEditable = false
                text.isSelectable = true
                text.isRichText = false
                text.isAutomaticLinkDetectionEnabled = false
                text.isAutomaticDataDetectionEnabled = false
                text.font = .systemFont(ofSize: NSFont.systemFontSize)
                let paragraph = NSMutableParagraphStyle()
                paragraph.lineSpacing = 4
                paragraph.paragraphSpacing = 5
                text.defaultParagraphStyle = paragraph
                text.textContainerInset = NSSize(width: 8, height: 8)
                text.textContainer?.widthTracksTextView = true
                text.string = notes
                text.textStorage?.addAttribute(.paragraphStyle, value: paragraph,
                                               range: NSRange(location: 0, length: text.string.utf16.count))
            }
            alert.informativeText = versions + "\n\n" + (english ? "Release notes for \(latest)" : "版本 \(latest) 的更新说明")
            alert.accessoryView = scroll
        } else {
            alert.informativeText = versions + "\n\n" + (english ? "No release notes are available for this version." : "该版本暂无发布说明。")
        }
        alert.addButton(withTitle: english ? "Close" : "关闭").keyEquivalent = "\r"
        alert.addButton(withTitle: english ? "Go to Download…" : "前往下载…").keyEquivalent = ""
        return alert
    }
}
