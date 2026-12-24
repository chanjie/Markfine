import Foundation
import MarkfineCore

/// Native-only and scoped to the running application. No launch agent or document access.
@MainActor
final class UpdateChecks {
    enum Result { case available(PublishedRelease), current, failed }
    private static let legacyAttemptKey = "releaseChecks.lastAttempt"
    private static let automaticDaysKey = "releaseChecks.automaticDays"
    private static let notifiedKey = "releaseChecks.notificationSucceeded"
    private static let permissionKey = "releaseChecks.notificationRequested"
    private static let availableKey = "releaseChecks.available"
    private let defaults: UserDefaults
    private let settings: ApplicationSettings
    private let installed: ReleaseVersion?
    private let fetch: () async throws -> PublishedRelease
    private let now: () -> Date
    private let calendar: () -> Calendar
    private var timer: Timer?
    private var running: Task<Void, Never>?
    private var observers: [NSObjectProtocol] = []
    private var notifying: Set<String> = []
    private var manual = false
    private var started = false
    var didCheck: ((Result, Bool) -> Void)?

    init(settings: ApplicationSettings, defaults: UserDefaults = .standard,
         installed: String? = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
         fetch: @escaping () async throws -> PublishedRelease = { try await ReleaseLookup.latest() },
         now: @escaping () -> Date = { Date() },
         calendar: @escaping () -> Calendar = {
             var calendar = Calendar(identifier: .gregorian)
             calendar.timeZone = .autoupdatingCurrent
             return calendar
         }) {
        self.settings = settings; self.defaults = defaults
        self.installed = installed.flatMap(ReleaseVersion.init)
        self.fetch = fetch; self.now = now; self.calendar = calendar
        if defaults.object(forKey: Self.automaticDaysKey) == nil {
            // The legacy date did not distinguish manual from automatic checks.
            // Treat its local day as already attempted when migrating.
            let days = (defaults.object(forKey: Self.legacyAttemptKey) as? Date).map { [dayKey($0)] } ?? []
            defaults.set(days, forKey: Self.automaticDaysKey)
        }
        if let installed = self.installed, let release = discoveredRelease, release.version <= installed {
            defaults.removeObject(forKey: Self.availableKey)
        }
    }

    private func dayKey(_ date: Date) -> String {
        let day = calendar().dateComponents([.year, .month, .day], from: date)
        return "\(day.year ?? 0)-\(day.month ?? 0)-\(day.day ?? 0)"
    }
    var discoveredRelease: PublishedRelease? {
        guard let data = defaults.dictionary(forKey: Self.availableKey),
              let tag = data["tag"] as? String, let release = PublishedRelease(tag: tag, notes: data["notes"] as? String) else { return nil }
        return release
    }
    private func remember(_ release: PublishedRelease) -> PublishedRelease {
        if let previous = discoveredRelease, previous.version > release.version { return previous }
        var record = ["tag": release.tag]
        if let notes = release.notes, notes.utf8.count <= 256 * 1024 { record["notes"] = notes }
        defaults.set(record, forKey: Self.availableKey)
        return release
    }
    func start() {
        guard !started else { return }
        started = true
        for name in [Notification.Name.NSCalendarDayChanged, .NSSystemTimeZoneDidChange, .NSSystemClockDidChange] {
            observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in self?.refresh() }
            })
        }
        refresh()
    }
    func stop() {
        started = false
        timer?.invalidate(); timer = nil
        running?.cancel()
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers.removeAll()
    }

    func refresh() {
        timer?.invalidate(); timer = nil
        guard started, settings.automaticUpdateChecks else {
            if !manual { running?.cancel() }
            return
        }
        guard running == nil, installed != nil else { return }
        let date = now()
        let days = defaults.stringArray(forKey: Self.automaticDaysKey) ?? []
        if days.contains(dayKey(date)) {
            guard let midnight = calendar().dateInterval(of: .day, for: date)?.end else { return }
            let timer = Timer(timeInterval: max(0.1, midnight.timeIntervalSince(date)), repeats: false) { [weak self] _ in
                Task { @MainActor in self?.refresh() }
            }
            timer.tolerance = 1
            self.timer = timer
            RunLoop.main.add(timer, forMode: .common)
            return
        }
        check(manually: false)
    }

    func checkManually() { check(manually: true) }

    private func check(manually: Bool) {
        guard started else { return }
        if manually { manual = true }
        guard running == nil else { return }
        timer?.invalidate(); timer = nil
        if !manually {
            let date = now(), day = dayKey(date)
            var days = defaults.stringArray(forKey: Self.automaticDaysKey) ?? []
            guard !days.contains(day) else { refresh(); return }
            days.append(day)
            // Also retain the old timestamp for a user who rolls back the app.
            defaults.set(date, forKey: Self.legacyAttemptKey)
            defaults.set(Array(days.suffix(366)), forKey: Self.automaticDaysKey)
        }
        running = Task { [weak self] in
            guard let self else { return }
            let result: Result
            do {
                guard let installed else { throw CancellationError() }
                try Task.checkCancellation()
                let release = try await fetch()
                result = release.version > installed ? .available(release) : .current
            } catch { result = .failed }
            let wasManual = manual
            manual = false; running = nil
            guard started else { return }
            if Task.isCancelled {
                // A manual request arriving while a disabled auto check is still unwinding
                // is a new user gesture, not an authorization to finish the cancelled task.
                if wasManual { checkManually() } else { refresh() }
                return
            }
            if wasManual || settings.automaticUpdateChecks {
                if case .available(let release) = result { didCheck?(.available(remember(release)), wasManual) }
                else { didCheck?(result, wasManual) }
            }
            refresh()
        }
    }

    func claimPermissionRequest() -> Bool {
        guard !defaults.bool(forKey: Self.permissionKey) else { return false }
        defaults.set(true, forKey: Self.permissionKey); return true
    }
    func beginReminder(_ release: PublishedRelease) -> Bool {
        if let last = defaults.string(forKey: Self.notifiedKey).flatMap(ReleaseVersion.init),
           release.version <= last { return false }
        return notifying.insert(release.version.number).inserted
    }
    func finishReminder(_ release: PublishedRelease, sent: Bool) {
        notifying.remove(release.version.number)
        if sent, defaults.string(forKey: Self.notifiedKey).flatMap(ReleaseVersion.init).map({ release.version > $0 }) ?? true {
            defaults.set(release.version.number, forKey: Self.notifiedKey)
        }
    }
}
