import Foundation

/// Parsed only for interactive Markdown previews. Output and Quick Look keep
/// their existing resource rules. The source is decoded once, never a URL route.
public enum PreviewImageReference: Sendable {
    case local(String)
    case remote(URL)

    public init?(_ source: String) {
        guard !source.isEmpty, source.utf8.count <= 8192, !source.contains("\\"),
              source.rangeOfCharacter(from: .controlCharacters) == nil,
              !source.hasPrefix("//") else { return nil }
        let parts = URLComponents(string: source)
        if let scheme = parts?.scheme?.lowercased(), scheme != "file" {
            guard scheme == "https", let parts, let host = parts.host?.lowercased(),
                  Self.publicHostname(host), parts.user == nil, parts.password == nil,
                  parts.port == nil || parts.port == 443, let url = parts.url else { return nil }
            var request = URLComponents(url: url, resolvingAgainstBaseURL: false)
            request?.fragment = nil
            guard let target = request?.url else { return nil }
            self = .remote(target); return
        }
        let encoded: String
        if let parts, parts.scheme?.lowercased() == "file" {
            guard source.lowercased().hasPrefix("file://"), [nil, "", "localhost"].contains(parts.host?.lowercased()),
                  parts.user == nil, parts.password == nil, parts.port == nil, parts.query == nil, parts.fragment == nil,
                  parts.percentEncodedPath.hasPrefix("/") else { return nil }
            encoded = parts.percentEncodedPath
        } else {
            guard !source.contains(":"), !source.contains("?"), !source.contains("#") else { return nil }
            encoded = source
        }
        guard let path = encoded.removingPercentEncoding, !path.hasPrefix("//"), !path.contains("\\"),
              path.rangeOfCharacter(from: .controlCharacters) == nil,
              ["png", "jpg", "jpeg", "gif", "webp", "tif", "tiff", "heic"].contains((path as NSString).pathExtension.lowercased()) else { return nil }
        self = .local(path)
    }

    private static func publicHostname(_ host: String) -> Bool {
        let labels = host.split(separator: ".", omittingEmptySubsequences: false)
        guard host.utf8.count <= 253, labels.count > 1,
              let suffix = labels.last, !["local", "localhost", "internal", "lan", "home", "arpa"].contains(suffix),
              suffix.utf8.contains(where: { (97...122).contains($0) }) else { return false }
        return labels.allSatisfy { label in
            (1...63).contains(label.utf8.count) && label.first != "-" && label.last != "-" &&
            label.utf8.allSatisfy { (97...122).contains($0) || (48...57).contains($0) || $0 == 45 }
        }
    }
}

public enum PreviewImageFailure: String, Error {
    case localPolicy = "local-policy"
    case remotePolicy = "remote-policy"
    case noLocation = "no-location"
    case directoryChanged = "directory-changed"
    case unavailable = "unavailable"
    case unsupported = "unsupported"
    case network = "network"
}
