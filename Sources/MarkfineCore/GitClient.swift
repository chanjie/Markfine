import Darwin
import Foundation

public enum GitFailure: Error, CustomStringConvertible, Sendable {
    case unavailable, notRepository, stale, invalidAddress, invalidReference, destinationExists
    case busy, cancelled, timeout, outputLimit, binaryConflict, unsafeConfiguration
    case command(String)
    public var description: String {
        switch self {
        case .unavailable: return "Git executable unavailable."
        case .notRepository: return "The selected directory is not a Git repository."
        case .stale: return "The repository or selected reference changed. Refresh and choose it again."
        case .invalidAddress: return "Use an HTTPS or SSH repository address without credentials, options or path traversal."
        case .invalidReference: return "Invalid or unavailable Git reference."
        case .destinationExists: return "The clone destination already exists."
        case .busy: return "Another Git operation is running."
        case .cancelled: return "Git operation cancelled."
        case .timeout: return "Git operation timed out."
        case .outputLimit: return "Git output exceeds the supported size."
        case .binaryConflict: return "This conflict cannot be edited as supported Unicode text. Resolve it with an external Git tool."
        case .unsafeConfiguration: return "The repository uses an unsupported or unsafe Git transport."
        case .command(let message): return message.isEmpty ? "Git operation failed." : message
        }
    }
}

public struct GitAddress: Sendable {
    public let value: String
    public let name: String
    public init(_ input: String) throws {
        let address = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !address.isEmpty, address.utf8.count <= 8192, !address.hasPrefix("-"),
              address.rangeOfCharacter(from: .whitespacesAndNewlines.union(.controlCharacters)) == nil,
              !address.contains("\\") else { throw GitFailure.invalidAddress }
        let path: String
        if let url = URLComponents(string: address), let scheme = url.scheme?.lowercased(), ["https", "ssh"].contains(scheme) {
            guard let host = url.host, !host.isEmpty, url.password == nil, url.query == nil, url.fragment == nil,
                  scheme == "ssh" || url.user == nil,
                  url.user.map({ $0.range(of: "^[A-Za-z0-9._-]+$", options: .regularExpression) != nil }) ?? true else { throw GitFailure.invalidAddress }
            path = url.path
        } else {
            guard let match = address.range(of: "^(?:[A-Za-z0-9._-]+@)?(?:[A-Za-z0-9][A-Za-z0-9.-]*|\\[[0-9A-Fa-f:]+\\]):[^:]+$", options: .regularExpression),
                  match == address.startIndex..<address.endIndex,
                  let separator = address.lastIndex(of: ":"), separator != address.index(before: address.endIndex) else { throw GitFailure.invalidAddress }
            path = String(address[address.index(after: separator)...])
        }
        let decoded = path.removingPercentEncoding ?? path
        let parts = decoded.split(separator: "/", omittingEmptySubsequences: true)
        guard let last = parts.last, !decoded.contains("\\"), decoded.rangeOfCharacter(from: .controlCharacters) == nil,
              parts.allSatisfy({ $0 != "." && $0 != ".." && !$0.hasPrefix("-") }) else { throw GitFailure.invalidAddress }
        let name = last.hasSuffix(".git") ? String(last.dropLast(4)) : String(last)
        guard Self.validName(name) else { throw GitFailure.invalidAddress }
        value = address; self.name = name
    }
    public static func validName(_ value: String) -> Bool {
        !value.isEmpty && value != "." && value != ".." && !value.hasPrefix("-") && value.utf8.count <= 255 &&
            !value.contains("/") && !value.contains("\\") && !value.contains(":") &&
            value.rangeOfCharacter(from: .controlCharacters) == nil
    }
}

public struct GitOutput: Sendable {
    public let data: Data
    public let error: String
    public let status: Int32
    public var text: String { String(decoding: data, as: UTF8.self) }
    public func checked(_ allowed: Set<Int32> = [0]) throws -> GitOutput {
        guard allowed.contains(status) else { throw GitFailure.command(error) }
        return self
    }
}

/// A bounded subprocess with two independently drained pipes. The command is
/// always an argument array; Markdown and the WebView never provide a shell.
private final class GitExecution: @unchecked Sendable {
    private let lock = NSLock()
    private var cancelled = false
    func cancel() { lock.lock(); cancelled = true; lock.unlock() }
    private var isCancelled: Bool { lock.lock(); defer { lock.unlock() }; return cancelled }

    func run(executable: URL, arguments: [String], environment: [String: String], timeout: TimeInterval, limit: Int) throws -> GitOutput {
        guard !isCancelled else { throw GitFailure.cancelled }
        let process = Process(), stdout = Pipe(), stderr = Pipe()
        process.executableURL = executable; process.arguments = arguments; process.environment = environment
        process.standardInput = FileHandle.nullDevice; process.standardOutput = stdout; process.standardError = stderr
        try process.run()
        let reads = [stdout.fileHandleForReading, stderr.fileHandleForReading]
        defer { for handle in reads { try? handle.close() } }
        try? stdout.fileHandleForWriting.close(); try? stderr.fileHandleForWriting.close()
        let descriptors = reads.map(\.fileDescriptor)
        for fd in descriptors { _ = fcntl(fd, F_SETFL, O_NONBLOCK) }
        var buffers = [Data(), Data()], closed = [false, false], bytes = [UInt8](repeating: 0, count: 65_536)
        let deadline = ProcessInfo.processInfo.systemUptime + timeout
        var abort: GitFailure?, stopAt: TimeInterval?
        while true {
            for index in descriptors.indices where !closed[index] {
                while true {
                    let count = Darwin.read(descriptors[index], &bytes, bytes.count)
                    if count > 0 {
                        let budget = index == 0 ? limit : 256 * 1024
                        if buffers[index].count + count > budget { abort = .outputLimit }
                        else { buffers[index].append(contentsOf: bytes.prefix(count)) }
                        continue
                    }
                    if count == 0 { closed[index] = true }
                    else if errno == EINTR { continue }
                    break
                }
            }
            if !process.isRunning { break }
            let now = ProcessInfo.processInfo.systemUptime
            if isCancelled { abort = .cancelled }
            else if now >= deadline && abort == nil { abort = .timeout }
            if abort != nil {
                if let stopAt {
                    if now - stopAt > 2, process.isRunning { _ = kill(process.processIdentifier, SIGKILL) }
                } else { process.terminate(); stopAt = now }
            }
            var pollFDs = descriptors.enumerated().map { pollfd(fd: closed[$0.offset] ? -1 : $0.element, events: Int16(POLLIN | POLLHUP), revents: 0) }
            _ = poll(&pollFDs, nfds_t(pollFDs.count), 100)
        }
        process.waitUntilExit()
        if let abort { throw abort }
        if isCancelled { throw GitFailure.cancelled }
        return GitOutput(data: buffers[0], error: GitClient.redacted(String(decoding: buffers[1], as: UTF8.self)), status: process.terminationStatus)
    }
}

public struct GitClient: Sendable {
    public let executable: URL
    public init(executable: URL) throws {
        guard executable.isFileURL, FileManager.default.isExecutableFile(atPath: executable.path) else { throw GitFailure.unavailable }
        self.executable = executable
    }
    public static func detected(custom: String? = nil) throws -> GitClient {
        if let custom { return try GitClient(executable: URL(fileURLWithPath: custom)) }
        for path in ["/opt/homebrew/bin/git", "/usr/local/bin/git", "/usr/bin/git"] {
            if let client = try? GitClient(executable: URL(fileURLWithPath: path)) { return client }
        }
        throw GitFailure.unavailable
    }
    static func redacted(_ message: String) -> String {
        let value = message.replacingOccurrences(of: "(?i)(https?://|ssh://)[^/\\s@]+@", with: "$1[redacted]@", options: .regularExpression)
            .replacingOccurrences(of: "\\u{1B}\\[[0-9;]*[A-Za-z]".replacingOccurrences(of: "\\u{1B}", with: "\u{1B}"), with: "", options: .regularExpression)
        return String(value.unicodeScalars.filter { $0.value >= 32 || $0.value == 10 || $0.value == 9 }).prefix(4000).description
    }
    public func run(_ arguments: [String], in directory: URL? = nil, network: Bool = false,
             timeout: TimeInterval = 30, limit: Int = 16 * 1024 * 1024, extraConfig: [String] = []) async throws -> GitOutput {
        var environment = ProcessInfo.processInfo.environment
        // A process-wide Git directory/index/config must not redirect this
        // operation. Authentication remains available for explicit network jobs.
        for key in Array(environment.keys) where key.hasPrefix("GIT_") {
            if network && ["GIT_ASKPASS", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_SSL_CAINFO", "GIT_SSH_VARIANT"].contains(key) { continue }
            environment.removeValue(forKey: key)
        }
        environment["LC_ALL"] = "C"; environment["GIT_TERMINAL_PROMPT"] = "0"
        environment["GIT_OPTIONAL_LOCKS"] = "0"; environment["GIT_EDITOR"] = "true"
        environment["GIT_SEQUENCE_EDITOR"] = "true"; environment["GIT_PAGER"] = "cat"
        var args = ["--no-pager", "--literal-pathspecs",
                    "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
                    "-c", "protocol.allow=never", "-c", "protocol.ext.allow=never", "-c", "protocol.file.allow=never",
                    "-c", "protocol.https.allow=\(network ? "always" : "never")",
                    "-c", "protocol.ssh.allow=\(network ? "always" : "never")",
                    "-c", "submodule.recurse=false", "-c", "fetch.recurseSubmodules=false",
                    "-c", "gc.auto=0", "-c", "maintenance.auto=false",
                    "-c", "merge.autoStash=false", "-c", "rebase.autoStash=false"]
        for value in extraConfig { args += ["-c", value] }
        if let directory { args += ["-C", directory.path] }
        args += arguments
        let execution = GitExecution(), launchArguments = args, launchEnvironment = environment
        return try await withTaskCancellationHandler(operation: {
            try await Task.detached(priority: .userInitiated) {
                try execution.run(executable: executable, arguments: launchArguments, environment: launchEnvironment, timeout: timeout, limit: limit)
            }.value
        }, onCancel: { execution.cancel() })
    }
    public func verify() async throws {
        let output = try await run(["--version"], timeout: 8, limit: 4096).checked()
        guard output.text.hasPrefix("git version ") else { throw GitFailure.unavailable }
    }
}
