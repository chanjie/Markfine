import Foundation
import MarkfineCore

/// Native-only and scoped to the running application. No launch agent or document access.
@MainActor
final class UpdateChecks {
    enum Result { case available(PublishedRelease), current, failed }
    private static let interval: TimeInterval = 86_400
    private static let lastAttemptKey = "releaseChecks.lastAttempt"
    private static let notifiedKey = "releaseChecks.highestNotified"
    private let defaults: UserDefaults
    private let settings: ApplicationSettings
    private let installed: ReleaseVersion?
    private let fetch: () async throws -> PublishedRelease
    private let now: () -> Date
    private var timer: Timer?
    private var running: Task<Void, Never>?
    private var manual = false
    private var started = false
    var didCheck: ((Result, Bool) -> Void)?

    init(settings: ApplicationSettings, defaults: UserDefaults = .standard,
         installed: String? = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
         fetch: @escaping () async throws -> PublishedRelease = { try await ReleaseLookup.latest() },
         now: @escaping () -> Date = { Date() }) {
        self.settings = settings; self.defaults = defaults
        self.installed = installed.flatMap(ReleaseVersion.init)
        self.fetch = fetch; self.now = now
    }

    func start() { started = true; refresh() }
    func stop() {
        started = false
        timer?.invalidate(); timer = nil
        running?.cancel()
    }

    func refresh() {
        timer?.invalidate(); timer = nil
        guard started, settings.automaticUpdateChecks else {
            if !manual { running?.cancel() }
            return
        }
        guard running == nil, installed != nil else { return }
        let date = now()
        if let last = defaults.object(forKey: Self.lastAttemptKey) as? Date {
            // Clock rollback must not postpone automatic checks indefinitely.
            let elapsed = max(0, date.timeIntervalSince(last))
            if last > date { defaults.set(date, forKey: Self.lastAttemptKey) }
            if elapsed < Self.interval {
                let timer = Timer(timeInterval: Self.interval - elapsed, repeats: false) { [weak self] _ in
                    Task { @MainActor in self?.refresh() }
                }
                timer.tolerance = 60
                self.timer = timer
                RunLoop.main.add(timer, forMode: .common)
                return
            }
        }
        check(manually: false)
    }

    func checkManually() { check(manually: true) }

    private func check(manually: Bool) {
        guard started else { return }
        if manually { manual = true }
        guard running == nil else { return }
        timer?.invalidate(); timer = nil
        defaults.set(now(), forKey: Self.lastAttemptKey)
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
                didCheck?(result, wasManual)
            }
            refresh()
        }
    }

    func claimReminder(_ release: PublishedRelease) -> Bool {
        if let last = defaults.string(forKey: Self.notifiedKey).flatMap(ReleaseVersion.init),
           release.version <= last { return false }
        defaults.set(release.version.number, forKey: Self.notifiedKey)
        return true
    }
}
