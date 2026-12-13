import Foundation

/// One read-only inventory. Edges point from a consumer to its dependency.
public struct TwinSnapshot: Decodable, Sendable {
    public struct Node: Decodable, Identifiable, Sendable {
        public let id: String
        public let label: String
        public let kind: String
        public let status: String?
        public let detail: String?
        public let source: String?
        public let metrics: [String: String]?
    }

    public struct Edge: Decodable, Sendable {
        public let from: String
        public let to: String
        public let relation: String?
        public let soft: Bool
    }

    public let timestamp: String
    public let nodes: [Node]
    public let byID: [String: Node]
    private let inputs: [String: [Edge]]
    private let consumers: [String: [Edge]]

    private enum CodingKeys: CodingKey { case timestamp, nodes, edges }

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        timestamp = try fields.decode(String.self, forKey: .timestamp)
        nodes = try fields.decode([Node].self, forKey: .nodes)
        let edges = try fields.decode([Edge].self, forKey: .edges)
        let index = Dictionary(nodes.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        guard index.count == nodes.count, edges.allSatisfy({ index[$0.from] != nil && index[$0.to] != nil }) else {
            throw DecodingError.dataCorruptedError(forKey: .edges, in: fields, debugDescription: "Ambiguous topology")
        }
        byID = index
        inputs = Dictionary(grouping: edges, by: \.from)
        consumers = Dictionary(grouping: edges, by: \.to)
    }

    public func search(_ query: String) -> [Node] {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !term.isEmpty else { return nodes }
        return nodes.filter { node in
            [node.label, node.kind, node.detail ?? "", node.status ?? ""].contains { $0.localizedStandardContains(term) }
        }
    }

    public func dependencies(of id: String) -> [Edge] { inputs[id] ?? [] }

    /// Match the browser: a required path wins even over a shorter optional path.
    public func impact(of id: String) -> (required: [Node], optional: [Node]) {
        func walk(includeSoft: Bool) -> Set<String> {
            var seen: Set = [id]
            var stack = [id]
            while let current = stack.popLast() {
                for edge in consumers[current] ?? [] where includeSoft || !edge.soft {
                    if seen.insert(edge.from).inserted { stack.append(edge.from) }
                }
            }
            seen.remove(id)
            return seen
        }
        let required = walk(includeSoft: false)
        let optional = walk(includeSoft: true).subtracting(required)
        return (nodes.filter { required.contains($0.id) }, nodes.filter { optional.contains($0.id) })
    }
}
