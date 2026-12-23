import Foundation

public struct SafeHTMLNode: Sendable {
    public let tag: String
    public let attributes: [(String, String)]
    public let children: [SafeHTMLNode]
    public let text: String?
    public init(tag: String, attributes: [(String, String)] = [], children: [SafeHTMLNode] = [], text: String? = nil) {
        self.tag = tag; self.attributes = attributes; self.children = children; self.text = text
    }
}

public enum HTMLPolicy {
    public static let inlineTags: Set<String> = ["span","strong","b","em","i","u","s","del","ins","mark","small","sub","sup","kbd","samp","var","q","abbr","ruby","rt","rp","br"]
    public static let blockTags: Set<String> = ["div","p","section","article","aside","address","header","footer","main","h1","h2","h3","h4","h5","h6","hr","pre","details","summary","ul","ol","li","dl","dt","dd","figure","figcaption","table","caption","thead","tbody","tfoot","tr","th","td","colgroup","col"]
    public static let voidTags: Set<String> = ["br","hr","col"]
    public static func escape(_ value: String) -> String {
        value.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
    }
    public static func parse(_ source: String, inline: Bool) -> SafeHTMLNode? {
        let allowed = inline ? inlineTags : blockTags
        guard source.utf8.count <= 256 * 1024, !source.contains("<script"), !source.contains("<style") else { return nil }
        let tag = source.replacingOccurrences(of: "<", with: "").split(whereSeparator: { $0 == " " || $0 == ">" || $0 == "/" }).first.map(String.init)?.lowercased() ?? ""
        guard allowed.contains(tag), source.lowercased().contains("</\(tag)>") || voidTags.contains(tag) else { return nil }
        return SafeHTMLNode(tag: tag, text: source)
    }
    public static func serialize(_ node: SafeHTMLNode) -> String {
        if let text = node.text { return escape(text) }
        return "<\(node.tag)></\(node.tag)>"
    }
}
