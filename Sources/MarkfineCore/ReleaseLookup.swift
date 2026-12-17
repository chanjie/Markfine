import Foundation

public struct ReleaseVersion: Comparable, Sendable {
    public let number: String
    private let components: [Int]

    public init?(_ number: String) {
        guard number.utf8.count <= 26 else { return nil }
        let parts = number.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3, parts.allSatisfy({ part in
            (1...8).contains(part.utf8.count) && (part.count == 1 || part.first != "0") &&
            part.utf8.allSatisfy { (48...57).contains($0) }
        }) else { return nil }
        self.number = number
        components = parts.compactMap { Int($0) }
    }

    public static func < (lhs: Self, rhs: Self) -> Bool {
        lhs.components.lexicographicallyPrecedes(rhs.components)
    }
}

public struct PublishedRelease: Sendable {
    public let tag: String
    public let version: ReleaseVersion
    public let notes: String?

    public init?(tag: String, notes: String? = nil) {
        let number = tag.hasPrefix("v") ? String(tag.dropFirst()) : tag
        guard let version = ReleaseVersion(number) else { return nil }
        self.tag = tag
        self.version = version
        self.notes = notes.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
    }

    // The API response never controls the host, route, or asset to open.
    public var page: URL { URL(string: "https://github.com/chanjie/Markfine/releases/tag/" + tag)! }
}

public enum ReleaseLookup {
    private static let endpoint = URL(string: "https://api.github.com/repos/chanjie/Markfine/releases/latest")!
    private static let limit = 256 * 1024
    private enum Failure: Error { case unexpectedResponse }
    private struct ReleaseMetadata: Decodable {
        let tag_name: String
        let draft: Bool
        let prerelease: Bool
        let body: String?

        private enum CodingKeys: String, CodingKey { case tag_name, draft, prerelease, body }

        init(from decoder: Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            tag_name = try fields.decode(String.self, forKey: .tag_name)
            draft = try fields.decode(Bool.self, forKey: .draft)
            prerelease = try fields.decode(Bool.self, forKey: .prerelease)
            body = try? fields.decode(String.self, forKey: .body)
        }
    }
    private final class RestrictedSession: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
            completionHandler(nil)
        }
        func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                        completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
            completionHandler(challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust ? .performDefaultHandling : .cancelAuthenticationChallenge, nil)
        }
    }

    public static func decode(_ data: Data) throws -> PublishedRelease {
        guard data.count <= limit else { throw Failure.unexpectedResponse }
        let metadata = try JSONDecoder().decode(ReleaseMetadata.self, from: data)
        guard !metadata.draft, !metadata.prerelease,
              let release = PublishedRelease(tag: metadata.tag_name, notes: metadata.body) else { throw Failure.unexpectedResponse }
        return release
    }

    public static func latest() async throws -> PublishedRelease {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.waitsForConnectivity = false
        config.timeoutIntervalForRequest = 10
        config.timeoutIntervalForResource = 15
        let session = URLSession(configuration: config, delegate: RestrictedSession(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        var request = URLRequest(url: endpoint)
        request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        request.setValue("Markfine", forHTTPHeaderField: "User-Agent")
        let (bytes, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse, http.url == endpoint, http.statusCode == 200,
              http.mimeType == "application/json", http.expectedContentLength <= Int64(limit) else { throw Failure.unexpectedResponse }
        var data = Data()
        for try await byte in bytes {
            guard data.count < limit else { throw Failure.unexpectedResponse }
            data.append(byte)
        }
        return try decode(data)
    }
}
