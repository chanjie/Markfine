import Darwin
import Foundation

public enum GitFailure: Error, CustomStringConvertible, Sendable {
    case unavailable, notRepository, stale, invalidAddress, invalidReference, destinationExists
    case busy, cancelled, timeout, outputLimit, binaryConflict, unmatchedConflict, unsafeConfiguration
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
        case .unmatchedConflict: return "The on-disk conflict blocks could not be matched to the Git index. Existing edits were retained. Resolve this file with your Git tool."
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
        if address.contains("://") {
            guard let url = URLComponents(string: address), let scheme = url.scheme?.lowercased(), ["https", "ssh"].contains(scheme),
                  let host = url.host, Self.hostAllowed(host), url.password == nil, url.query == nil, url.fragment == nil,
                  url.port.map({ (1...65535).contains($0) }) ?? true,
                  scheme == "ssh" || url.user == nil,
                  url.user.map({ $0.range(of: "^[A-Za-z0-9_][A-Za-z0-9._-]*$", options: .regularExpression) != nil }) ?? true else { throw GitFailure.invalidAddress }
            path = url.percentEncodedPath
        } else {
            let host = #"^(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?(?:[A-Za-z0-9][A-Za-z0-9.-]*|\[[0-9A-Fa-f:]+\]):"#
            guard let prefix = address.range(of: host, options: .regularExpression), !address.contains("?"), !address.contains("#") else { throw GitFailure.invalidAddress }
            path = String(address[prefix.upperBound...])
        }
        guard let decoded = path.removingPercentEncoding, !decoded.isEmpty, decoded == decoded.trimmingCharacters(in: .whitespacesAndNewlines),
              !decoded.contains("%"), !decoded.hasPrefix("//"), !decoded.hasPrefix(":") else { throw GitFailure.invalidAddress }
        let parts = decoded.split(separator: "/", omittingEmptySubsequences: true)
        guard let last = parts.last, !decoded.contains("\\"), decoded.rangeOfCharacter(from: .controlCharacters) == nil,
              parts.allSatisfy({ $0 != "." && $0 != ".." && !$0.hasPrefix("-") }) else { throw GitFailure.invalidAddress }
        let name = last.lowercased().hasSuffix(".git") ? String(last.dropLast(4)) : String(last)
        guard Self.validName(name) else { throw GitFailure.invalidAddress }
        value = address; self.name = name
    }
    private static func hostAllowed(_ host: String) -> Bool {
        host.range(of: "^(?:[A-Za-z0-9][A-Za-z0-9.-]*|\\[[0-9A-Fa-f:]+\\])$", options: .regularExpression) != nil
    }
    public static func validName(_ value: String) -> Bool {
        !value.isEmpty && value != "." && value != ".." && !value.hasPrefix("-") && value.utf8.count <= 255 &&
            value.lowercased() != ".git" && value == value.trimmingCharacters(in: .whitespacesAndNewlines) &&
            !value.contains("/") && !value.contains("\\") && !value.contains(":") &&
            value.rangeOfCharacter(from: .controlCharacters) == nil
    }
}

struct GitOutput: Sendable {
    let data: Data
    let error: String
    let status: Int32
    var text: String { String(decoding: data, as: UTF8.self) }
    var singleLine: String { text.hasSuffix("\n") ? String(text.dropLast()) : text }
    func checked(_ allowed: Set<Int32> = [0]) throws -> GitOutput {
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
                for _ in 0..<8 {
                    let count = Darwin.read(descriptors[index], &bytes, bytes.count)
                    if count > 0 {
                        let budget = index == 0 ? limit : 256 * 1024
                        if buffers[index].count + count > budget {
                            if index == 0 { abort = .outputLimit }
                        } else { buffers[index].append(contentsOf: bytes.prefix(count)) }
                        continue
                    }
                    if count == 0 { closed[index] = true }
                    else if errno == EINTR { continue }
                    break
                }
            }
            if !process.isRunning && closed.allSatisfy({ $0 }) { break }
            let now = ProcessInfo.processInfo.systemUptime
            if isCancelled { abort = .cancelled }
            else if now >= deadline && abort == nil { abort = .timeout }
            if abort != nil && process.isRunning {
                if let stopAt {
                    if now - stopAt > 2, process.isRunning { _ = kill(process.processIdentifier, SIGKILL) }
                } else { process.terminate(); stopAt = now }
            } else if abort != nil { break }
            var pollFDs = descriptors.enumerated().map { pollfd(fd: closed[$0.offset] ? -1 : $0.element, events: Int16(POLLIN | POLLHUP), revents: 0) }
            _ = poll(&pollFDs, nfds_t(pollFDs.count), 35)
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
        // Prefer real installed executables. The /usr/bin/git stub can prompt
        // for developer tools on machines that have no Git installation.
        for path in ["/opt/homebrew/bin/git", "/usr/local/bin/git", "/Library/Developer/CommandLineTools/usr/bin/git",
                     "/Applications/Xcode.app/Contents/Developer/usr/bin/git"] {
            if let client = try? GitClient(executable: URL(fileURLWithPath: path)) { return client }
        }
        throw GitFailure.unavailable
    }
    static func redacted(_ message: String) -> String {
        let value = message.replacingOccurrences(of: "(?i)(?:https?|ssh)://[^\\s'\"<>]+", with: "[remote URL]", options: .regularExpression)
            .replacingOccurrences(of: "\u{1B}\\[[0-9;]*[A-Za-z]", with: "", options: .regularExpression)
        return String(value.unicodeScalars.filter { $0.value >= 32 || $0.value == 10 || $0.value == 9 }).prefix(4000).description
    }
    func run(_ arguments: [String], in directory: URL? = nil, network: Bool = false,
             timeout: TimeInterval = 30, limit: Int = 16 * 1024 * 1024, extraConfig: [String] = []) async throws -> GitOutput {
        var environment = ProcessInfo.processInfo.environment
        // A process-wide Git directory/index/config must not redirect this
        // operation. Authentication remains available for explicit network jobs.
        for key in Array(environment.keys) where key.hasPrefix("GIT_") {
            if network && ["GIT_ASKPASS", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_SSL_CAINFO", "GIT_SSH_VARIANT"].contains(key) { continue }
            environment.removeValue(forKey: key)
        }
        environment["LC_ALL"] = "C"; environment["GIT_TERMINAL_PROMPT"] = "0"
        if !network { environment["GIT_NO_LAZY_FETCH"] = "1" }
        environment["GIT_OPTIONAL_LOCKS"] = "0"; environment["GIT_EDITOR"] = "true"
        environment["GIT_SEQUENCE_EDITOR"] = "true"; environment["GIT_PAGER"] = "cat"
        var args = ["--no-pager", "--literal-pathspecs",
                    "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
                    "-c", "protocol.allow=never", "-c", "protocol.ext.allow=never", "-c", "protocol.file.allow=never",
                    "-c", "protocol.https.allow=\(network ? "always" : "never")",
                    "-c", "protocol.ssh.allow=\(network ? "always" : "never")",
                    "-c", "submodule.recurse=false", "-c", "fetch.recurseSubmodules=false",
                    "-c", "gc.auto=0", "-c", "maintenance.auto=false",
                    "-c", "merge.autoStash=false", "-c", "rebase.autoStash=false",
                    "-c", "core.quotePath=false", "-c", "push.followTags=false", "-c", "push.recurseSubmodules=no"]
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
    func externalFilters(in directory: URL) async throws -> Set<String> {
        // Protocol policy governs Git itself, not commands launched by a user
        // configuration. Reject a file operation if it actually needs an
        // external clean/smudge filter, including a global Git LFS filter.
        let result = try await run(["config", "--includes", "--null", "--get-regexp", "^filter\\..*\\.(process|clean|smudge)$"],
                                   in: directory, timeout: 8, limit: 1024 * 1024).checked([0, 1])
        var names = Set<String>()
        for record in result.text.split(separator: "\0") {
            guard let separator = record.firstIndex(of: "\n") else { throw GitFailure.unsafeConfiguration }
            let key = record[..<separator], value = record[record.index(after: separator)...]
            if value.isEmpty { continue }
            guard let suffix = key.lastIndex(of: "."), suffix > key.index(key.startIndex, offsetBy: 7) else { throw GitFailure.unsafeConfiguration }
            let name = String(key[key.index(key.startIndex, offsetBy: 7)..<suffix])
            guard name.utf8.count <= 200, name.rangeOfCharacter(from: .controlCharacters) == nil, !name.contains("=") else { throw GitFailure.unsafeConfiguration }
            names.insert(name)
        }
        guard names.count <= 64 else { throw GitFailure.unsafeConfiguration }
        return names
    }
    static func filterOverrides(_ names: Set<String>) -> [String] {
        return names.sorted().flatMap { name in
            let key = "filter." + name
            return [key + ".process=", key + ".clean=/usr/bin/false", key + ".smudge=/usr/bin/false", key + ".required=true"]
        }
    }
    func hasExternalMergeDriver(in directory: URL) async throws -> Bool {
        let result = try await run(["config", "--includes", "--null", "--get-regexp", "^merge\\..*\\.driver$"],
                                   in: directory, timeout: 8, limit: 1024 * 1024).checked([0, 1])
        return result.text.split(separator: "\0").contains { record in
            guard let newline = record.firstIndex(of: "\n") else { return true }
            return !record[record.index(after: newline)...].isEmpty
        }
    }
    public func probe(at start: URL) async throws -> GitRepositoryIdentity? {
        guard start.isFileURL else { throw GitFailure.stale }
        let startingFolder = try FileOperationItem(start.standardizedFileURL)
        guard startingFolder.directory else { throw GitFailure.stale }
        let top = try await run(["rev-parse", "--show-toplevel"], in: startingFolder.url, timeout: 8, limit: 32 * 1024)
        if top.status == 128 && top.error.lowercased().contains("not a git repository") { return nil }
        let path = try top.checked().singleLine
        guard path.hasPrefix("/") else { throw GitFailure.stale }
        let root = URL(fileURLWithPath: path, isDirectory: true).standardizedFileURL
        let prefix = root.path == "/" ? "/" : root.path + "/"
        guard startingFolder.url.path == root.path || startingFolder.url.path.hasPrefix(prefix) else { throw GitFailure.stale }
        async let privatePath = run(["rev-parse", "--absolute-git-dir"], in: root, timeout: 8, limit: 32 * 1024)
        async let commonPath = run(["rev-parse", "--path-format=absolute", "--git-common-dir"], in: root, timeout: 8, limit: 32 * 1024)
        let gitDir = try await privatePath.checked().singleLine, common = try await commonPath.checked().singleLine
        guard gitDir.hasPrefix("/"), common.hasPrefix("/") else { throw GitFailure.stale }
        try startingFolder.verify()
        return try GitRepositoryIdentity(root: root, common: URL(fileURLWithPath: common, isDirectory: true).standardizedFileURL,
                                         gitDir: URL(fileURLWithPath: gitDir, isDirectory: true).standardizedFileURL)
    }
    public func initialize(in directory: FileOperationItem) async throws {
        try directory.verify()
        guard directory.directory, try await probe(at: directory.url) == nil else { throw GitFailure.stale }
        try directory.verify()
        _ = try await run(["init", "--template=", "--initial-branch=main", "--", "."], in: directory.url, timeout: 30).checked()
    }
    public func clone(_ address: GitAddress, destination parent: FileOperationItem, name: String) async throws -> URL {
        guard GitAddress.validName(name) else { throw GitFailure.invalidAddress }
        // A private sibling is created exclusively; publishing uses an
        // exclusive rename. Existing names, even symlinks, never get reused.
        let stage = try FileOperations.beginClone(in: parent, name: name)
        // A failure leaves only the private staging directory. It is never
        // reused or exposed as a completed clone.
        try stage.verify()
        _ = try await run(["clone", "--no-checkout", "--no-recurse-submodules", "--origin", "origin", "--template=", "--", address.value, stage.url.path],
                          in: parent.url, network: true, timeout: 300).checked()
        try Task.checkCancellation()
        guard let repository = try await probe(at: stage.url), repository.root.path == stage.url.path else { throw GitFailure.stale }
        try await GitRepository(identity: repository, git: self).checkoutNewClone()
        try Task.checkCancellation()
        return try FileOperations.finishClone(stage, in: parent, name: name).url
    }
}
