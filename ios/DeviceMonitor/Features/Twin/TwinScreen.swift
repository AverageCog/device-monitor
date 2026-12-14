import DMCore
import SwiftUI

struct TwinLauncher: View {
    @State private var presented = false

    var body: some View {
        Button { presented = true } label: {
            HStack {
                Label("Digital Twin", systemImage: "cube")
                    .font(.headline)
                Spacer()
                Text("Topology & impact").font(.subheadline).foregroundStyle(Theme.textSecondary)
                Image(systemName: "chevron.right").font(.caption.bold())
            }
            .padding(Theme.Spacing.l)
            .dmSurface()
        }
        .tint(Theme.accent)
        .accessibilityIdentifier("digital-twin")
        .sheet(isPresented: $presented) { TwinScreen() }
    }
}

private struct TwinScreen: View {
    @Environment(HubStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var snapshot: TwinSnapshot?
    @State private var query = ""
    @State private var refresh = 0
    @State private var failed = false

    var body: some View {
        NavigationStack {
            Group {
                if let snapshot {
                    topology(snapshot)
                } else if failed {
                    ContentUnavailableView("Twin unavailable", systemImage: "cube",
                                           description: Text("Check access and refresh to try again."))
                } else {
                    ProgressView("Loading topology…")
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .dmScreen()
            .navigationTitle("Digital Twin")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Button("Refresh", systemImage: "arrow.clockwise") { refresh += 1 }
                        .disabled(snapshot == nil && !failed)
                }
            }
        }
        .tint(Theme.accent)
        // View-owned task: leaving the sheet cancels the pinned request. A failed
        // refresh never leaves a previously authorized snapshot on screen.
        .task(id: refresh) {
            snapshot = nil
            failed = false
            do {
                let result = try await store.loadTwin()
                guard !Task.isCancelled else { return }
                snapshot = result
            } catch {
                guard !Task.isCancelled else { return }
                failed = true
            }
        }
    }

    private func topology(_ graph: TwinSnapshot) -> some View {
        let matches = graph.search(query)
        return List {
            Section {
                Label("\(graph.nodes.count) nodes", systemImage: "point.3.connected.trianglepath.dotted")
                    .font(.headline)
                Group {
                    if let stamp = graph.timestamp,
                       let date = (try? Date(stamp, strategy: .iso8601)) ??
                           (try? Date(stamp, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true))) {
                        Text("Snapshot: \(date.formatted())")
                    } else {
                        Text("Snapshot: Not recorded")
                    }
                }
                .font(.caption).foregroundStyle(Theme.textSecondary)
            }
            .listRowBackground(Theme.surface1)
            if graph.nodes.isEmpty {
                ContentUnavailableView("No nodes in this snapshot", systemImage: "cube")
                    .listRowBackground(Color.clear)
            } else if matches.isEmpty {
                ContentUnavailableView.search(text: query)
                    .listRowBackground(Color.clear)
            } else {
                TwinLinks(title: "Topology · \(matches.count)", nodes: matches)
            }
        }
        .searchable(text: $query, prompt: "Nodes, states, sources or metrics")
        .navigationDestination(for: String.self) { id in
            if let node = graph.byID[id] { TwinDetail(graph: graph, node: node) }
        }
    }
}

private struct TwinLinks: View {
    let title: String
    let nodes: [TwinSnapshot.Node]

    var body: some View {
        Section(title) {
            ForEach(nodes) { node in
                NavigationLink(value: node.id) {
                    VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
                        Text(node.label).font(.headline).foregroundStyle(Theme.textPrimary)
                        Text("\(node.kind) · \(node.displayState)")
                            .font(.subheadline).foregroundStyle(Theme.textSecondary)
                    }
                }
            }
        }
        .listRowBackground(Theme.surface1)
    }
}

private struct TwinDetail: View {
    let graph: TwinSnapshot
    let node: TwinSnapshot.Node

    var body: some View {
        let dependencies = graph.dependencies(of: node.id)
        let impact = graph.impact(of: node.id)
        List {
            Section(node.kind) {
                LabeledContent("Status", value: node.displayState)
                if node.status != node.displayState { LabeledContent("Coverage", value: node.status) }
                if let detail = node.detail, !detail.isEmpty { Text(detail) }
                if let source = node.source { LabeledContent("Source", value: source) }
                if let metrics = node.metrics {
                    ForEach(metrics.keys.sorted(), id: \.self) { key in
                        LabeledContent(key, value: metrics[key].flatMap { $0.isEmpty ? nil : $0 } ?? "—")
                    }
                }
            }
            .listRowBackground(Theme.surface1)
            Section("Depends on · \(dependencies.count)") {
                ForEach(dependencies.indices, id: \.self) { index in
                    let edge = dependencies[index]
                    NavigationLink(value: edge.to) {
                        VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
                            Text(graph.byID[edge.to]?.label ?? edge.to).font(.headline)
                            Text([edge.soft ? "Optional" : "Required", edge.relation].compactMap { $0 }.joined(separator: " · "))
                                .font(.subheadline).foregroundStyle(Theme.textSecondary)
                        }
                    }
                }
                if dependencies.isEmpty { Text("No known dependencies") }
            }
            .listRowBackground(Theme.surface1)
            Section("Potential impact") {
                Text("Includes indirect dependents. Optional means every path to this node uses an optional link.")
                    .font(.subheadline).foregroundStyle(Theme.textSecondary)
                if impact.required.isEmpty && impact.optional.isEmpty { Text("No known dependents") }
            }
            .listRowBackground(Theme.surface1)
            if !impact.required.isEmpty {
                TwinLinks(title: "Required · \(impact.required.count)", nodes: impact.required)
            }
            if !impact.optional.isEmpty {
                TwinLinks(title: "Optional · \(impact.optional.count)", nodes: impact.optional)
            }
        }
        .dmScreen()
        .navigationTitle(node.label)
        .navigationBarTitleDisplayMode(.inline)
    }
}
