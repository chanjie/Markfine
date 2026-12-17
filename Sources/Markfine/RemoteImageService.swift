import Darwin
import Foundation
import MarkfineCore

/// User-enabled ordinary HTTPS image loading. It is deliberately separate from
/// the configured S3 service and never accepts credentials or redirects.
actor RemoteImageService {
    private struct Key: Hashable { let document: String; let revision: String; let url: URL }
    private var active: [Key: (UUID, Task<LocalImage, Error>)] = [:]
    private var cached: [Key: LocalImage] = [:]
    private var order: [Key] = []
    private var cacheBytes = 0
    private var running = 0
    private var queue: [(UUID, CheckedContinuation<Void, Error>)] = []

    private final class Delegate: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
            completionHandler(nil)
        }
        func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                        completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
            completionHandler(challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust ? .performDefaultHandling : .cancelAuthenticationChallenge, nil)
        }
    }

    func read(_ url: URL, documentID: String, revision: String, cachedOnly: Bool = false) async throws -> LocalImage {
        let key = Key(document: documentID, revision: revision, url: url)
        if let image = cached[key] { return image }
        guard !cachedOnly else { throw PreviewImageFailure.unavailable }
        if let existing = active[key] { return try await existing.1.value }
        guard active.count < 64 else { throw PreviewImageFailure.unavailable }
        let id = UUID()
        let task = Task {
            try await self.acquire(id)
            defer { self.release() }
            try Task.checkCancellation()
            return try await Self.fetch(url)
        }
        active[key] = (id, task)
        defer { if active[key]?.0 == id { active[key] = nil } }
        let result = try await task.value
        guard active[key]?.0 == id else { throw CancellationError() }
        while let first = order.first, cacheBytes + result.data.count > 24 * 1_048_576 || order.count >= 128 {
            removeCached(first)
        }
        cached[key] = result; order.append(key); cacheBytes += result.data.count
        return result
    }

    func discard(revision: String) {
        for key in Array(active.keys) where key.revision == revision { active.removeValue(forKey: key)?.1.cancel() }
        for key in Array(cached.keys) where key.revision == revision { removeCached(key) }
    }

    private func removeCached(_ key: Key) {
        if let entry = cached.removeValue(forKey: key) { cacheBytes -= entry.data.count }
        order.removeAll { $0 == key }
    }
    private func acquire(_ id: UUID) async throws {
        try Task.checkCancellation()
        if running < 3 { running += 1; return }
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { queue.append((id, $0)) }
        } onCancel: { Task { await self.cancel(id) } }
    }
    private func cancel(_ id: UUID) {
        if let index = queue.firstIndex(where: { $0.0 == id }) { queue.remove(at: index).1.resume(throwing: CancellationError()) }
    }
    private func release() {
        if queue.isEmpty { running -= 1 } else { queue.removeFirst().1.resume() }
    }

    private static func fetch(_ url: URL) async throws -> LocalImage {
        guard let host = url.host, await Task.detached(operation: { resolvesToPublicAddresses(host) }).value else {
            throw PreviewImageFailure.network
        }
        try Task.checkCancellation()
        var request = URLRequest(url: url)
        request.setValue("image/*", forHTTPHeaderField: "Accept")
        request.setValue("Markfine", forHTTPHeaderField: "User-Agent")
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.waitsForConnectivity = false
        config.timeoutIntervalForRequest = 15
        config.timeoutIntervalForResource = 20
        let session = URLSession(configuration: config, delegate: Delegate(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        do {
            let (bytes, response) = try await session.bytes(for: request)
            guard let http = response as? HTTPURLResponse, http.url == url, http.statusCode == 200 else { throw PreviewImageFailure.network }
            let limit = 16 * 1_048_576
            guard http.expectedContentLength <= Int64(limit) else { throw PreviewImageFailure.unsupported }
            var data = Data()
            if http.expectedContentLength > 0 { data.reserveCapacity(Int(http.expectedContentLength)) }
            for try await byte in bytes {
                guard data.count < limit else { throw PreviewImageFailure.unsupported }
                data.append(byte)
            }
            guard let image = try? ImageStore.validatedImage(data) else { throw PreviewImageFailure.unsupported }
            return image
        } catch let failure as PreviewImageFailure { throw failure }
        catch {
            try Task.checkCancellation()
            throw PreviewImageFailure.network
        }
    }

    // Best-effort DNS filtering, not a DNS pin: URLSession still owns routing
    // and validates TLS with the original hostname. No app cookies or credentials.
    private static func resolvesToPublicAddresses(_ host: String) -> Bool {
        var result: UnsafeMutablePointer<addrinfo>?, hints = addrinfo()
        hints.ai_family = AF_UNSPEC; hints.ai_socktype = SOCK_STREAM
        guard getaddrinfo(host, nil, &hints, &result) == 0, let first = result else { return false }
        defer { freeaddrinfo(first) }
        var item: UnsafeMutablePointer<addrinfo>? = first
        while let current = item {
            let info = current.pointee
            guard let address = info.ai_addr else { return false }
            if info.ai_family == AF_INET {
                var ip = address.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr }
                let allowed = withUnsafeBytes(of: &ip) { b in
                    let a = b[0], c = b[1], d = b[2]
                    return a != 0 && a != 10 && a != 127 && a < 224 &&
                        !(a == 169 && c == 254) && !(a == 172 && (16...31).contains(c)) &&
                        !(a == 192 && (c == 168 || c == 0 || (c == 88 && d == 99))) &&
                        !(a == 100 && (64...127).contains(c)) && !(a == 198 && (c == 18 || c == 19 || c == 51 && d == 100)) &&
                        !(a == 203 && c == 0 && d == 113)
                }
                if !allowed { return false }
            } else if info.ai_family == AF_INET6 {
                var ip = address.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { $0.pointee.sin6_addr }
                let allowed = withUnsafeBytes(of: &ip) { b in
                    b[0] & 0xe0 == 0x20 && !(b[0] == 0x20 && (b[1] == 0x02 ||
                        b[1] == 0x01 && (b[2] < 0x02 || b[2] == 0x0d && b[3] == 0xb8)))
                }
                if !allowed { return false }
            } else { return false }
            item = info.ai_next
        }
        return true
    }
}
