import Foundation

/// One read-only inventory. Edges point from a consumer to its dependency.
public struct TwinSnapshot: Decodable, Sendable {
    public struct Node: Decodable, Identifiable, Sendable {
        public let id: String
        public let label: String
        public let kind: String
        public let status: String
        public let displayState: String
        public let detail: String?
        public let source: String?
        public let metrics: [String: String]?

        private enum CodingKeys: CodingKey { case id, label, kind, status, state, detail, source, metrics }

        public init(from decoder: Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            func text(_ key: CodingKeys) throws -> String? {
                try fields.decodeIfPresent(String.self, forKey: key).flatMap { $0.isEmpty ? nil : $0 }
            }
            id = try fields.decode(String.self, forKey: .id)
            guard !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                throw DecodingError.dataCorruptedError(forKey: .id, in: fields, debugDescription: "Empty node ID")
            }
            label = try text(.label) ?? id
            kind = try text(.kind) ?? "unspecified"
            status = try text(.status) ?? "unknown"
            detail = try text(.detail)
            source = try text(.source)
            metrics = try fields.decodeIfPresent([String: Metric].self, forKey: .metrics)?.mapValues(\.text)
            let state = try text(.state)
            let runtime = metrics?["State"].flatMap { $0.isEmpty ? nil : $0 } ?? state
            let health = metrics?["Health"].flatMap { $0.isEmpty ? nil : $0 }
            // Like the viewer, only refine observed coverage, and never mask a failed runtime.
            if status.lowercased() != "observed" {
                displayState = status
            } else if let runtime, Self.failures.contains(runtime.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) {
                displayState = runtime
            } else {
                displayState = health ?? runtime ?? status
            }
        }

        private static let failures: Set<String> = ["down", "failed", "offline", "error", "unhealthy", "crashed", "dead"]

        private struct Metric: Decodable {
            let text: String

            init(from decoder: Decoder) throws {
                let value = try decoder.singleValueContainer()
                if value.decodeNil() {
                    text = ""
                } else if let string = try? value.decode(String.self) {
                    text = string
                } else if let key = decoder.codingPath.last?.stringValue, key == "State" || key == "Health" {
                    throw DecodingError.dataCorruptedError(in: value, debugDescription: "\(key) must be a string or null")
                } else if let flag = try? value.decode(Bool.self) {
                    text = String(flag)
                } else if let integer = try? value.decode(Int.self) {
                    text = String(integer)
                } else {
                    text = String(try value.decode(Double.self))
                }
            }
        }
    }

    public struct Edge: Decodable, Sendable {
        public let from: String
        public let to: String
        public let relation: String?
        public let soft: Bool

        private enum CodingKeys: CodingKey { case from, to, relation, soft, source }

        public init(from decoder: Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            from = try fields.decode(String.self, forKey: .from)
            to = try fields.decode(String.self, forKey: .to)
            relation = try fields.decodeIfPresent(String.self, forKey: .relation)
            soft = try fields.decodeIfPresent(Bool.self, forKey: .soft) ?? false
            _ = try fields.decodeIfPresent(String.self, forKey: .source)
        }
    }

    public let timestamp: String?
    public let nodes: [Node]
    public let byID: [String: Node]
    private let inputs: [String: [Edge]]
    private let consumers: [String: [Edge]]

    private enum CodingKeys: CodingKey { case timestamp, nodes, edges }

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        timestamp = try fields.decodeIfPresent(String.self, forKey: .timestamp)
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
            let fields = [node.id, node.label, node.kind, node.status, node.displayState, node.source ?? "", node.detail ?? ""]
            return fields.contains { $0.localizedStandardContains(term) } ||
                node.metrics?.contains { $0.key.localizedStandardContains(term) || $0.value.localizedStandardContains(term) } == true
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
