import AppKit
import MarkfineCore
import UserNotifications

/// Local OS notifications only. Never registers for remote notifications or uses a push service.
@MainActor
final class ExportNotifications: NSObject, UNUserNotificationCenterDelegate {
    var diagnostic: ((String, Error?) -> Void)?
    var unavailable: (() -> Void)?
    var reveal: ((URL) -> Void)?
    var updateSelected: ((PublishedRelease, Bool) -> Void)?
    nonisolated private static let updateCategories = ["markfine.release.zh", "markfine.release.en"]
    nonisolated private static let viewRelease = "markfine.viewRelease"
    private var asked = false
    func activate() {
        let center = UNUserNotificationCenter.current(); center.delegate = self
        center.setNotificationCategories(Set(zip(Self.updateCategories, ["查看版本", "View Release"]).map { id, title in
            UNNotificationCategory(identifier: id, actions: [
                UNNotificationAction(identifier: Self.viewRelease, title: title, options: [.foreground])
            ], intentIdentifiers: [])
        }))
    }
    func prepare() async {
        let center = UNUserNotificationCenter.current(); center.delegate = self
        let settings = await center.notificationSettings()
        guard settings.authorizationStatus == .notDetermined, !asked else { return }
        asked = true
        do { if try await !center.requestAuthorization(options: [.alert]) { diagnostic?("notificationPermissionDenied", nil) } }
        catch { diagnostic?("notificationPermissionFailure", error) }
    }
    func send(success: Bool, name: String, english: Bool, fileURL: URL? = nil) async {
        await send(success: success, name: name, english: english, fileURL: fileURL, diagram: false)
    }
    func sendSavedDiagram(fileURL: URL, english: Bool) async {
        await send(success: true, name: fileURL.lastPathComponent, english: english, fileURL: fileURL, diagram: true)
    }
    func announce(_ release: PublishedRelease, english: Bool, stillEnabled: () -> Bool) async -> Bool {
        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        guard stillEnabled(), settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional else { return false }
        let content = UNMutableNotificationContent()
        content.title = english ? "Markfine update available" : "Markfine 有新版本"
        content.body = english ? "Version \(release.version.number) is available on GitHub." : "版本 \(release.version.number) 已在 GitHub 发布。"
        content.categoryIdentifier = Self.updateCategories[english ? 1 : 0]
        content.userInfo = ["releaseTag": release.tag]
        do {
            try await center.add(UNNotificationRequest(identifier: "markfine.release." + release.version.number, content: content, trigger: nil))
            return true
        } catch { return false }
    }
    private func send(success: Bool, name: String, english: Bool, fileURL: URL?, diagram: Bool) async {
        let center = UNUserNotificationCenter.current(); center.delegate = self
        let settings = await center.notificationSettings()
        guard settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional else { diagnostic?("notificationUnavailable", nil); return }
        let content = UNMutableNotificationContent()
        content.title = diagram ? (english ? "Diagram PNG saved" : "流程图 PNG 已保存")
            : english ? (success ? "Export complete" : "Export failed") : (success ? "导出成功" : "导出失败")
        content.body = String(name.prefix(180)) + (success ? "" : (english ? " — Your original document is unchanged. See Markfine for details." : "——原文档未改变，请返回 Markfine 查看详情。"))
        if success, let fileURL, fileURL.isFileURL {
            content.userInfo = ["exportURL": fileURL.absoluteString, "outputKind": diagram ? "diagram" : "document"]
        }
        do { try await center.add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)) }
        catch { diagnostic?("notificationDeliveryFailure", error) }
    }
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions { [.banner, .list] }
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let content = response.notification.request.content
        let action = response.actionIdentifier
        if Self.updateCategories.contains(content.categoryIdentifier) {
            guard action == Self.viewRelease || action == UNNotificationDefaultActionIdentifier,
                  let tag = content.userInfo["releaseTag"] as? String, let release = PublishedRelease(tag: tag) else { return }
            await MainActor.run { self.updateSelected?(release, action == Self.viewRelease) }
            return
        }
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
              let value = response.notification.request.content.userInfo["exportURL"] as? String,
              let url = URL(string: value), url.isFileURL, url.host == nil || url.host == "" || url.host == "localhost",
               url.user == nil, url.password == nil, url.port == nil, url.query == nil, url.fragment == nil else { return }
        let kind = response.notification.request.content.userInfo["outputKind"] as? String
        let allowed = kind == "diagram" ? ["png"] : kind == nil || kind == "document" ? ["pdf", "docx"] : []
        guard allowed.contains(url.pathExtension.lowercased()) else { return }
        await MainActor.run {
            guard (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else { self.unavailable?(); return }
            if let reveal = self.reveal { reveal(url) } else { FinderReveal.show(url) }
        }
    }
}
