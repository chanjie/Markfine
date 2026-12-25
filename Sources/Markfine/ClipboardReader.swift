import AppKit
import Foundation
import MarkfineCore
import UniformTypeIdentifiers

/// Snapshot only the representations needed for a user-initiated paste.
@MainActor
enum ClipboardReader {
    static func read(_ pasteboard: NSPasteboard) throws -> (input: ClipboardInput, archive: Data?) {
        let archive = pasteboard.data(forType: ClipboardContents.archiveType)
        if archive != nil { return (ClipboardInput(), archive) }

        let items = pasteboard.pasteboardItems ?? []
        let files = items.filter { $0.types.contains(.fileURL) }
        if !files.isEmpty {
            // Finder may offer an image of the file's icon as TIFF. Never paste
            // that representation in place of the file the user copied.
            guard items.count == 1, files.count == 1,
                  let address = files[0].string(forType: .fileURL),
                  let url = URL(string: address), url.isFileURL,
                  url.host == nil || url.host == "" || url.host == "localhost",
                  url.query == nil, url.fragment == nil else { throw ImageStoreFailure.unsupported }
            return (ClipboardInput(text: pasteboard.string(forType: .string), fileURL: url), nil)
        }
        return (ClipboardInput(png: pasteboard.data(forType: .png),
                               jpeg: pasteboard.data(forType: NSPasteboard.PasteboardType("public.jpeg")),
                               tiff: pasteboard.data(forType: .tiff),
                               text: pasteboard.string(forType: .string),
                               gif: pasteboard.data(forType: NSPasteboard.PasteboardType(UTType.gif.identifier))), nil)
    }
    static let imageTypes: [NSPasteboard.PasteboardType] = [.fileURL, .png, .init(UTType.jpeg.identifier), .init(UTType.gif.identifier), .tiff]

    /// The dragging pasteboard is owned by this gesture, not the user's general
    /// clipboard. Preserve item order and prefer the actual GIF representation.
    static func draggedImages(_ pasteboard: NSPasteboard) throws -> [ClipboardInput] {
        let items = pasteboard.pasteboardItems ?? []
        guard (1...128).contains(items.count) else { throw ImageStoreFailure.unsupported }
        var total = 0
        return try items.map { item in
            if let address = item.string(forType: .fileURL) {
                guard let url = URL(string: address), url.isFileURL,
                      url.host == nil || url.host == "" || url.host == "localhost", url.query == nil, url.fragment == nil else { throw ImageStoreFailure.denied }
                return ClipboardInput(fileURL: url)
            }
            let gif = item.data(forType: .init(UTType.gif.identifier))
            let png = gif == nil ? item.data(forType: .png) : nil
            let jpeg = gif == nil && png == nil ? item.data(forType: .init(UTType.jpeg.identifier)) : nil
            let tiff = gif == nil && png == nil && jpeg == nil ? item.data(forType: .tiff) : nil
            guard let data = gif ?? png ?? jpeg ?? tiff, !data.isEmpty, data.count <= 64 * 1_048_576 else { throw ImageStoreFailure.unsupported }
            total += data.count; guard total <= 256 * 1_048_576 else { throw ImageStoreFailure.temporaryLimit }
            return ClipboardInput(png: png, jpeg: jpeg, tiff: tiff, gif: gif)
        }
    }
}
