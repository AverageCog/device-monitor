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

    @Test func sparseExportKeepsScalarMetricsAndRequiredDependencies() throws {
        let payload = #"""
        {"nodes":[
          {"id":"db"},
          {"id":"api","label":"","kind":null,"status":"observed","state":"offline","source":"probe",
           "metrics":{"CPU":12.5,"Clients":0,"Enabled":false,"Disk":null,"Version":"release-23"}}],
         "edges":[{"from":"api","to":"db","relation":"uses"}]}
        """#
        let graph = try HubJSON.decode(TwinSnapshot.self, from: Data(payload.utf8))
        #expect(graph.timestamp == nil)
        #expect(graph.byID["db"]?.displayState == "unknown")
        let api = try #require(graph.byID["api"])
        #expect(api.label == "api")
        #expect(api.kind == "unspecified")
        #expect(api.status == "observed")
        #expect(api.displayState == "offline")
        #expect(api.metrics == ["CPU":"12.5", "Clients":"0", "Enabled":"false", "Disk":"", "Version":"release-23"])
        #expect(graph.impact(of: "db").required.map(\.id) == ["api"])
        for query in ["Offline", "observed", "probe", "clients", "12.5", "false", "release-23"] {
            #expect(graph.search(query).map(\.id) == ["api"])
        }
    }

    @Test func observedStateFollowsViewerPrecedence() throws {
        let payload = #"""
        {"timestamp":null,"nodes":[
          {"id":"a","status":"Observed","state":"running","metrics":{"State":"DOWN","Health":"healthy"}},
          {"id":"b","status":"observed","state":"offline","metrics":{"State":"running","Health":"degraded"}},
          {"id":"c","status":"observed","state":"stopped","metrics":{"State":null,"Health":""}},
          {"id":"d","status":"documented","state":"offline"}],
         "edges":[{"from":"a","to":"b","relation":"uses","soft":null}]}
        """#
        let graph = try HubJSON.decode(TwinSnapshot.self, from: Data(payload.utf8))
        #expect(graph.nodes.map(\.displayState) == ["DOWN", "degraded", "stopped", "documented"])
        #expect(graph.search("offline").isEmpty)
        #expect(graph.dependencies(of: "a").first?.soft == false)
    }

    @Test func rejectsMalformedExportFields() {
        for (field, invalid) in [
            (#""a""#, #"" ""#),
            (#""label":"Root""#, #""label":false"#),
            (#""kind":"host""#, #""kind":3"#),
            (#""kind":"host""#, #""state":true"#),
            (#"{"CPU":"1%"}"#, "[]"),
            (#""CPU":"1%""#, #""CPU":{}"#),
            (#""CPU":"1%""#, #""CPU":[]"#),
            (#""CPU":"1%""#, #""State":0"#),
            (#""CPU":"1%""#, #""Health":true"#),
            (#""soft":false"#, #""soft":"false""#),
            (#""soft":false"#, #""source":42"#),
            (#""2025-01-01T12:00:00Z""#, "123")
        ] {
            let broken = Self.sample.replacingOccurrences(of: field, with: invalid)
            #expect(throws: DecodingError.self) { try HubJSON.decode(TwinSnapshot.self, from: Data(broken.utf8)) }
        }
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
