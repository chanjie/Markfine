import Darwin
import Foundation

public enum ExternalLinkFailure: Error {
    case invalid, unsavedRelativePath, unavailable, executable, missing, inaccessible, directoryChanged
    case ambiguous([String])
}

public struct OpenLinkDestination: Equatable, Sendable {
    public let url: URL
    public let matchedIdentity: FileIdentity?
    public let parentIdentity: FileIdentity?
    fileprivate let original: String
    fileprivate let documentURL: URL?
    fileprivate let documentParent: FileIdentity?
    fileprivate let completeSuffix: Bool

    /// Re-resolve rather than silently adopting a new exact name or a second candidate.
    public func verify() throws {
        guard try ExternalLink.openingDestination(original, documentURL: documentURL,
                                                   parentIdentity: documentParent, completeSuffix: completeSuffix) == self else {
            throw ExternalLinkFailure.directoryChanged
        }
    }
}

public enum ExternalLink {
    /// Resolve only on an explicit user gesture. This never reads or opens the destination itself.
    public static func destination(_ href: String, documentURL: URL?, forTextEditing: Bool = false) throws -> URL {
        let url = try parse(href, documentURL: documentURL)
        if !url.isFileURL { return url }
        return try checked(url, fragment: URLComponents(string: href)?.percentEncodedFragment, forTextEditing: forTextEditing)
    }

    /// Only a truly absent, suffix-less exact name can fall back to one ordinary sibling.
    public static func openingDestination(_ href: String, documentURL: URL?, parentIdentity: FileIdentity?,
                                          completeSuffix: Bool) throws -> OpenLinkDestination {
        let url = try parse(href, documentURL: documentURL)
        func result(_ target: URL, identity: FileIdentity? = nil, parent: FileIdentity? = nil) -> OpenLinkDestination {
            OpenLinkDestination(url: target, matchedIdentity: identity, parentIdentity: parent,
                                original: href, documentURL: documentURL, documentParent: parentIdentity, completeSuffix: completeSuffix)
        }
        if !url.isFileURL { return result(url) }
        let relative = !href.hasPrefix("/") && URL(string: href)?.scheme == nil
        func verifyBase() throws {
            guard relative else { return }
            guard let documentURL, let parentIdentity,
                  directoryIdentity(documentURL.deletingLastPathComponent()) == parentIdentity else {
                throw ExternalLinkFailure.directoryChanged
            }
        }
        try verifyBase()
        let exact = url.standardizedFileURL
        let fragment = URLComponents(string: href)?.percentEncodedFragment
        var info = stat()
        if lstat(exact.path, &info) == 0 {
            let target = try checked(exact, fragment: fragment, forTextEditing: true)
            let identity = try regularIdentity(target)
            guard let parent = directoryIdentity(target.deletingLastPathComponent()),
                  matchesFile(target, identity: identity) else { throw ExternalLinkFailure.directoryChanged }
            try verifyBase()
            return result(target, identity: identity, parent: parent)
        }
        guard errno == ENOENT else { throw ExternalLinkFailure.inaccessible }
        guard completeSuffix, exact.pathExtension.isEmpty, !url.hasDirectoryPath else { throw ExternalLinkFailure.missing }
        let match = try uniqueSibling(of: exact)
        let target = try checked(match.url, fragment: fragment, forTextEditing: true)
        guard target.path == match.url.path, try regularIdentity(target) == match.identity,
              directoryIdentity(target.deletingLastPathComponent()) == match.parent else {
            throw ExternalLinkFailure.directoryChanged
        }
        try verifyBase()
        return result(target, identity: match.identity, parent: match.parent)
    }

    private static func regularIdentity(_ url: URL) throws -> FileIdentity {
        var value = stat()
        guard lstat(url.path, &value) == 0 else {
            throw errno == ENOENT ? ExternalLinkFailure.missing : ExternalLinkFailure.inaccessible
        }
        guard value.st_mode & S_IFMT == S_IFREG else { throw ExternalLinkFailure.executable }
        let values = try url.resourceValues(forKeys: [.isAliasFileKey, .isPackageKey])
        guard values.isAliasFile != true, values.isPackage != true else { throw ExternalLinkFailure.executable }
        let identity = FileIdentity(value)
        guard matchesFile(url, identity: identity) else { throw ExternalLinkFailure.directoryChanged }
        return identity
    }

    public static func matchesFile(_ url: URL, identity: FileIdentity) -> Bool {
        var value = stat()
        return lstat(url.path, &value) == 0 && value.st_mode & S_IFMT == S_IFREG && FileIdentity(value) == identity
    }

    private static func directoryIdentity(_ url: URL) -> FileIdentity? {
        var value = stat()
        guard lstat(url.path, &value) == 0, value.st_mode & S_IFMT == S_IFDIR else { return nil }
        return FileIdentity(value)
    }

    private static func uniqueSibling(of exact: URL) throws -> (url: URL, identity: FileIdentity, parent: FileIdentity) {
        let parent = exact.deletingLastPathComponent(), folder = parent.resolvingSymlinksInPath()
        let fd = Darwin.open(folder.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else {
            throw errno == ENOENT ? ExternalLinkFailure.missing : ExternalLinkFailure.inaccessible
        }
        guard let stream = fdopendir(fd) else { Darwin.close(fd); throw ExternalLinkFailure.inaccessible }
        defer { closedir(stream) }
        var directory = stat()
        guard fstat(fd, &directory) == 0 else { throw ExternalLinkFailure.inaccessible }
        let identity = FileIdentity(directory)
        let name = exact.lastPathComponent
        var matches: [(name: String, identity: FileIdentity)] = []
        while true {
            errno = 0
            guard let entry = readdir(stream) else {
                guard errno == 0 else { throw ExternalLinkFailure.inaccessible }
                break
            }
            let filename = withUnsafePointer(to: &entry.pointee.d_name) {
                $0.withMemoryRebound(to: CChar.self, capacity: Int(entry.pointee.d_namlen) + 1) { String(validatingCString: $0) }
            }
            guard let filename, let dot = filename.lastIndex(of: "."), dot != filename.startIndex,
                  filename.index(after: dot) != filename.endIndex, filename[..<dot] == name[...] else { continue }
            var value = stat()
            guard fstatat(fd, filename, &value, AT_SYMLINK_NOFOLLOW) == 0 else { throw ExternalLinkFailure.inaccessible }
            guard value.st_mode & S_IFMT == S_IFREG else { continue }
            matches.append((filename, FileIdentity(value)))
        }
        // Do not adopt a replaced directory, candidate, or newly-created exact name.
        var original = stat()
        guard directoryIdentity(folder) == identity, parent.resolvingSymlinksInPath().path == folder.path,
              fstatat(fd, name, &original, AT_SYMLINK_NOFOLLOW) != 0, errno == ENOENT else {
            throw ExternalLinkFailure.directoryChanged
        }
        guard let match = matches.first else { throw ExternalLinkFailure.missing }
        guard matches.count == 1 else { throw ExternalLinkFailure.ambiguous(matches.map(\.name).sorted()) }
        return (folder.appendingPathComponent(match.name), match.identity, identity)
    }

    private static func parse(_ href: String, documentURL: URL?) throws -> URL {
        guard !href.isEmpty, href.utf16.count <= 8192, !href.hasPrefix("//"), !href.contains("\\"),
              let decoded = href.removingPercentEncoding,
              decoded.rangeOfCharacter(from: .controlCharacters) == nil else { throw ExternalLinkFailure.invalid }
        let candidate = URL(string: href)
        if let url = candidate, let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme) {
            guard url.host?.isEmpty == false, url.user == nil, url.password == nil else { throw ExternalLinkFailure.invalid }; return url
        }
        let url: URL
        if let scheme = candidate?.scheme {
            guard scheme.lowercased() == "file", let candidate, candidate.host == nil || candidate.host == "" || candidate.host == "localhost",
                  candidate.user == nil, candidate.password == nil else { throw ExternalLinkFailure.invalid }
            url = candidate
        } else if href.hasPrefix("/") {
            guard let path = URLComponents(string: href)?.path else { throw ExternalLinkFailure.invalid }
            url = URL(fileURLWithPath: path)
        }
        else {
            guard let documentURL else { throw ExternalLinkFailure.unsavedRelativePath }
            guard let relative = URL(string: href, relativeTo: documentURL.deletingLastPathComponent().appendingPathComponent("", isDirectory: true)) else { throw ExternalLinkFailure.invalid }
            url = relative.absoluteURL
        }
        guard url.isFileURL, !url.path.isEmpty else { throw ExternalLinkFailure.invalid }
        return url
    }

    private static func checked(_ url: URL, fragment: String?, forTextEditing: Bool) throws -> URL {
        let target = url.standardizedFileURL.resolvingSymlinksInPath()
        let blocked: Set<String> = ["app", "command", "sh", "bash", "zsh", "fish", "scpt", "applescript", "workflow", "py", "pl", "rb", "js", "jar", "pkg", "dmg", "terminal", "webloc", "url"]
        guard !blocked.contains(target.pathExtension.lowercased()) || forTextEditing && TextDocument.isKnownText(target) else { throw ExternalLinkFailure.executable }
        // File URL standardization drops fragments. Preserve the encoded chapter separately
        // from the filesystem path, including literal encoded '#' characters in file names.
        guard var components = URLComponents(url: target, resolvingAgainstBaseURL: false) else { throw ExternalLinkFailure.invalid }
        components.percentEncodedFragment = fragment
        guard let destination = components.url else { throw ExternalLinkFailure.invalid }
        return destination
    }
}
