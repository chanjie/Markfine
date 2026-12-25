import AppKit
import WebKit
import MarkfineCore

/// External image drops are delivered to the same editor image task as paste.
/// Ordinary text dragging inside WebKit retains its existing input behavior.
@MainActor
final class EditorDropView: WKWebView {
    var acceptsImages: (() -> Bool)?
    var imageDrop: (([ClipboardInput], CGPoint) -> Bool)?
    var dropFailed: ((Error) -> Void)?

    private func imageGesture(_ sender: any NSDraggingInfo) -> Bool {
        sender.draggingPasteboard.types?.contains(where: { ClipboardReader.imageTypes.contains($0) }) == true
    }
    override func draggingEntered(_ sender: any NSDraggingInfo) -> NSDragOperation {
        if imageGesture(sender) { return acceptsImages?() == true ? .copy : [] }
        return super.draggingEntered(sender)
    }
    override func draggingUpdated(_ sender: any NSDraggingInfo) -> NSDragOperation {
        if imageGesture(sender) { return acceptsImages?() == true ? .copy : [] }
        return super.draggingUpdated(sender)
    }
    override func prepareForDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        if imageGesture(sender) { return acceptsImages?() == true }
        return super.prepareForDragOperation(sender)
    }
    override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        guard imageGesture(sender) else { return super.performDragOperation(sender) }
        guard acceptsImages?() == true else { return false }
        do {
            let items = try ClipboardReader.draggedImages(sender.draggingPasteboard)
            var point = convert(sender.draggingLocation, from: nil)
            if !isFlipped { point.y = bounds.height - point.y }
            return imageDrop?(items, point) == true
        } catch { dropFailed?(error); return false }
    }
}
