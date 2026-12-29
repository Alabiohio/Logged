import Foundation
import XCTest
@testable import LoggedMobile

final class LoggedClientTests: XCTestCase {
    func testSharedFixturesNormalizeAndRejectInvalidEvents() async throws {
        let sender = RecordingSender()
        let configuration = try LoggedClientConfiguration(batchSize: 10)
        let client = LoggedClient(configuration: configuration, sender: sender)

        let single = try loadFixture("valid/single-event.json")
        try await client.logEvent(single)
        let batch = try loadFixture("valid/batch.json")
        guard case .array(let events)? = batch["events"] else {
            return XCTFail("valid batch fixture has no events array")
        }
        for value in events {
            guard case .object(let event) = value else { return XCTFail("fixture event is not an object") }
            try await client.logEvent(event)
        }
        try await client.flush()

        let requests = await sender.requests
        XCTAssertEqual(requests.count, 1)
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: requests[0].body) as? [String: Any])
        let submitted = try XCTUnwrap(body["events"] as? [[String: Any]])
        XCTAssertEqual(submitted.count, 3)
        XCTAssertEqual(submitted[0]["eventId"] as? String, "evt_checkout_01")
        XCTAssertEqual(submitted[1]["eventId"] as? String, "evt_batch_01")
        XCTAssertEqual(submitted[0]["source"] as? String, "server")

        let partial = try loadFixture("invalid/partial-batch.json")
        guard case .array(let invalidEvents)? = partial["events"],
              case .object(let badEvent) = invalidEvents[1] else {
            return XCTFail("partial-batch fixture has no invalid event")
        }
        do {
            try await client.logEvent(badEvent)
            XCTFail("invalid log level was accepted")
        } catch let error as LoggedValidationError {
            XCTAssertEqual(error.code, "INVALID_LOG_LEVEL")
        }

        let timestamp = try loadFixture("invalid/invalid-timestamp.json")
        do {
            try await client.logEvent(timestamp)
            XCTFail("invalid timestamp was accepted")
        } catch let error as LoggedValidationError {
            XCTAssertEqual(error.code, "INVALID_TIMESTAMP")
        }
        try await client.close()
    }

    func testRetryReusesBatchAndIdempotencyKey() async throws {
        let sender = RecordingSender(responses: [
            LoggedBatchResponse(statusCode: 503, headers: ["Retry-After": "0"], body: Data()),
            successResponse(1),
        ])
        let configuration = try LoggedClientConfiguration(
            batchSize: 1,
            retryBaseDelay: 0,
            retryMaxDelay: 0
        )
        let client = LoggedClient(configuration: configuration, sender: sender)

        try await client.info("retry me")
        let requests = await sender.requests
        XCTAssertEqual(requests.count, 2)
        XCTAssertEqual(requests[0].body, requests[1].body)
        XCTAssertEqual(requests[0].key, requests[1].key)
        try await client.close()
    }

    func testBoundedQueueAndCloseLifecycle() async throws {
        let sender = RecordingSender()
        let configuration = try LoggedClientConfiguration(batchSize: 2, maxQueueSize: 1)
        let client = LoggedClient(configuration: configuration, sender: sender)
        try await client.info("queued")
        do {
            try await client.info("overflow")
            XCTFail("queue overflow was silently accepted")
        } catch LoggedSDKError.queueFull(let capacity) {
            XCTAssertEqual(capacity, 1)
        }
        let queuedCount = await client.bufferedCount
        XCTAssertEqual(queuedCount, 1)
        try await client.flush()
        let flushedCount = await client.bufferedCount
        XCTAssertEqual(flushedCount, 0)
        try await client.close()
        do {
            try await client.info("after close")
            XCTFail("closed client accepted a new event")
        } catch LoggedSDKError.clientClosed {}
    }

    func testPartialServerRejectionIsReportedAfterAcknowledgment() async throws {
        let body = Data("""
        {"success":true,"accepted":0,"queued":0,"rejected":1,"rejectedEvents":[{"index":0,"error":{"code":"INVALID_EVENT","message":"rejected"}}]}
        """.utf8)
        let sender = RecordingSender(responses: [LoggedBatchResponse(statusCode: 202, body: body)])
        let client = LoggedClient(
            configuration: try LoggedClientConfiguration(batchSize: 1),
            sender: sender
        )
        do {
            try await client.info("server rejects")
            XCTFail("partial rejection was not surfaced")
        } catch LoggedSDKError.partialBatch(let rejected) {
            XCTAssertEqual(rejected.count, 1)
            XCTAssertEqual(rejected[0].error.code, "INVALID_EVENT")
        }
        let bufferedCount = await client.bufferedCount
        XCTAssertEqual(bufferedCount, 0)
        try await client.close()
    }

    func testRedactsSecretKeysAndTokenStringsBeforeSending() async throws {
        let sender = RecordingSender()
        let client = LoggedClient(
            configuration: try LoggedClientConfiguration(batchSize: 1),
            sender: sender
        )
        try await client.info(
            "access_token=secret-value",
            fields: [
                "metadata": .object(["password": .string("hidden-value")]),
            ]
        )
        let requests = await sender.requests
        let body = try XCTUnwrap(String(data: requests[0].body, encoding: .utf8))
        XCTAssertFalse(body.contains("secret-value"))
        XCTAssertFalse(body.contains("hidden-value"))
        XCTAssertTrue(body.contains("[REDACTED]"))
        try await client.close()
    }

    private func loadFixture(_ relativePath: String) throws -> [String: LoggedJSONValue] {
        var directory = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        for _ in 0..<8 {
            let fixture = relativePath.split(separator: "/").reduce(
                directory.appendingPathComponent("conformance").appendingPathComponent("v2")
            ) { url, component in
                url.appendingPathComponent(String(component))
            }
            if FileManager.default.fileExists(atPath: fixture.path) {
                let raw = try JSONSerialization.jsonObject(with: Data(contentsOf: fixture))
                guard case .object(let event) = try LoggedJSONValue.fromFoundation(raw) else {
                    throw LoggedValidationError(code: "INVALID_EVENT", message: "Fixture root must be an object.")
                }
                return event
            }
            directory.deleteLastPathComponent()
        }
        throw LoggedValidationError(code: "INVALID_EVENT", message: "Could not locate shared v2 fixture \(relativePath).")
    }

    private func successResponse(_ count: Int) -> LoggedBatchResponse {
        let body = Data("""
        {"success":true,"accepted":\(count),"queued":\(count),"rejected":0,"rejectedEvents":[]}
        """.utf8)
        return LoggedBatchResponse(statusCode: 202, body: body)
    }
}

private actor RecordingSender: LoggedBatchSender {
    struct Request: Sendable {
        let body: Data
        let key: String
    }

    private(set) var requests: [Request] = []
    private var responses: [LoggedBatchResponse]

    init(responses: [LoggedBatchResponse] = []) {
        self.responses = responses
    }

    func send(batch: Data, idempotencyKey: String) async throws -> LoggedBatchResponse {
        requests.append(Request(body: batch, key: idempotencyKey))
        if !responses.isEmpty { return responses.removeFirst() }
        let envelope = try JSONSerialization.jsonObject(with: batch) as! [String: Any]
        let count = (envelope["events"] as! [Any]).count
        let body = Data("""
        {"success":true,"accepted":\(count),"queued":\(count),"rejected":0,"rejectedEvents":[]}
        """.utf8)
        return LoggedBatchResponse(statusCode: 202, body: body)
    }
}
