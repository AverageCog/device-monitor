import Foundation
import Testing
@testable import DMCore

@Suite struct TwinTests {
    static let sample = #"""
    {"timestamp":"2025-01-01T12:00:00Z","nodes":[
      {"id":"a","label":"Root","kind":"host","metrics":{"CPU":"1%"}},
      {"id":"b","label":"Worker","kind":"service","detail":"Job queue"},
      {"id":"c","label":"Portal","kind":"app"},
      {"id":"d","label":"Archive","kind":"storage"}],"edges":[
      {"from":"b","to":"a","relation":"runs on","soft":false},
      {"from":"c","to":"b","soft":false},{"from":"a","to":"c","soft":false},
      {"from":"c","to":"a","soft":true},{"from":"d","to":"c","soft":true}]}
    """#

    @Test func snapshotUsesPairedGETAndSearchesDetails() async throws {
        let (hub, api) = try LiveHubAPITests.setUp()
        hub.onRequest { _ in .json(200, Self.sample) }
        let snapshot = try await api.twinSnapshot()
        #expect(hub.calls.map { $0.method + " " + $0.path } == ["GET /api/twin/snapshot"])
        #expect(snapshot.nodes.first?.metrics?["CPU"] == "1%")
        #expect(snapshot.search(" QUEUE ").map(\.id) == ["b"])
        #expect(snapshot.dependencies(of: "b").first?.relation == "runs on")
        let impact = snapshot.impact(of: "a")
        #expect(Set(impact.required.map(\.id)) == ["b", "c"])
        #expect(impact.optional.map(\.id) == ["d"])
    }

    @Test func capabilityRequiresExplicitEnablement() throws {
        for payload in ["{}", #"{"canViewTwin":"true"}"#] {
            #expect(try HubJSON.decode(HubInfo.self, from: Data(payload.utf8)).canViewTwin != true)
        }
        #expect(try HubJSON.decode(HubInfo.self, from: Data(#"{"canViewTwin":true}"#.utf8)).canViewTwin == true)
    }

    @Test func rejectsDuplicateNodesAndDanglingEdges() {
        for replacement in ["b", "missing"] {
            let broken = Self.sample.replacingOccurrences(of: #""id":"a""#, with: "\"id\":\"\(replacement)\"")
            #expect(throws: DecodingError.self) { try HubJSON.decode(TwinSnapshot.self, from: Data(broken.utf8)) }
        }
    }

    @MainActor @Test func cancellationDoesNotRevokeOrSend() async throws {
        let (hub, api) = try LiveHubAPITests.setUp()
        let store = HubStore(api: api, preferences: Preferences())
        let task = Task { try await store.loadTwin() }
        task.cancel()
        await #expect(throws: HubError.cancelled) { try await task.value }
        #expect(hub.calls.isEmpty)
        #expect(store.connection == .idle)
    }

    @MainActor @Test func deniedTwinDoesNotEndEnrollment() async throws {
        let (hub, api) = try LiveHubAPITests.setUp()
        hub.onRequest { _ in .json(403, #"{"error":"Denied"}"#) }
        let store = HubStore(api: api, preferences: Preferences())
        do {
            _ = try await store.loadTwin()
            Issue.record("Expected access denial")
        } catch {
            #expect(error.kind == .rejected)
        }
        #expect(store.connection == .idle)
    }

    @MainActor @Test func revokedEnrollmentEndsSession() async throws {
        let (hub, api) = try LiveHubAPITests.setUp()
        hub.onRequest { _ in .json(401, "{}") }
        let store = HubStore(api: api, preferences: Preferences())
        do {
            _ = try await store.loadTwin()
            Issue.record("Expected revocation")
        } catch {
            #expect(error.isUnauthorized)
        }
        #expect(store.connection == .unauthorized)
    }
}
