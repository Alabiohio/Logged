import CoreFoundation
import Foundation

public struct LoggedClientConfiguration: Sendable {
    public var environment: String?
    public var batchSize: Int
    public var maxBatchBytes: Int
    public var maxQueueSize: Int
    public var maxRetries: Int
    public var retryBaseDelay: TimeInterval
    public var retryMaxDelay: TimeInterval

    public init(
        environment: String? = nil,
        batchSize: Int = 100,
        maxBatchBytes: Int = 256 * 1024,
        maxQueueSize: Int = 1000,
        maxRetries: Int = 3,
        retryBaseDelay: TimeInterval = 0.25,
        retryMaxDelay: TimeInterval = 5
    ) throws {
        guard environment.map({ ["development", "staging", "production"].contains($0) }) ?? true else {
            throw LoggedValidationError(code: "INVALID_ENVIRONMENT", message: "Environment must be development, staging, or production.")
        }
        guard (1...100).contains(batchSize),
              (1...(256 * 1024)).contains(maxBatchBytes),
              maxQueueSize > 0,
              (0...10).contains(maxRetries),
              retryBaseDelay.isFinite, retryBaseDelay >= 0,
              retryMaxDelay.isFinite, retryMaxDelay >= retryBaseDelay,
              retryMaxDelay <= Double(UInt64.max / 1_000_000_000) else {
            throw LoggedValidationError(code: "INVALID_CONFIGURATION", message: "Client configuration contains an out-of-range value.")
        }
        self.environment = environment
        self.batchSize = batchSize
        self.maxBatchBytes = maxBatchBytes
        self.maxQueueSize = maxQueueSize
        self.maxRetries = maxRetries
        self.retryBaseDelay = retryBaseDelay
        self.retryMaxDelay = retryMaxDelay
    }
}

public actor LoggedClient {
    private struct PendingBatch {
        let body: Data
        let idempotencyKey: String
        let events: [[String: LoggedJSONValue]]
    }

    private struct SuccessEnvelope: Decodable {
        let success: Bool
        let accepted: Int
        let queued: Int
        let rejected: Int
        let rejectedEvents: [LoggedRejectedEvent]
    }

    private struct APIErrorEnvelope: Decodable {
        struct Detail: Decodable {
            let code: String?
            let message: String?
        }
        let error: Detail?
    }

    private static let levels: Set<String> = ["log", "debug", "info", "success", "warn", "error"]
    private static let retryableStatuses: Set<Int> = [408, 425, 429, 500, 502, 503, 504]
    private static let stringLimits: [String: Int] = [
        "source": 64, "url": 2048, "pathname": 2048, "stack": 51200,
        "release": 256, "serverName": 256, "traceId": 256, "spanId": 256,
        "transaction": 256,
    ]
    private static let objectLimits: [String: Int] = [
        "metadata": 51200, "tags": 16384, "contexts": 16384, "exception": 51200,
    ]
    private static let sensitiveKey = try! NSRegularExpression(
        pattern: "(password|passwd|secret|token|apikey|accesstoken|refreshtoken|authorization|bearer|cookie|sessionid|session|jwt|clientsecret|privatekey|credential|auth)"
    )
    private static let tokenPatterns = [
        ("(authorization\\s*:\\s*)(bearer\\s*)?([A-Za-z0-9._~+/-]{4,})", "$1[REDACTED]"),
        ("\\bBearer\\s+[A-Za-z0-9._~+/-]{4,}", "[REDACTED]"),
        ("((?:api[_-]?key|client[_-]?secret|secret|token|access[_-]?token|refresh[_-]?token|session[_-]?id|password|passwd|cookie|jwt|authorization|bearer)[\\s:=]+)([A-Za-z0-9._~+/-]+(?:-[A-Za-z0-9._~+/-]+)*)", "$1[REDACTED]"),
    ]

    private let configuration: LoggedClientConfiguration
    private let sender: any LoggedBatchSender
    private var queue: [[String: LoggedJSONValue]] = []
    private var pending: PendingBatch?
    private var activeDrain: Task<Void, Error>?
    private var closing = false
    private var closed = false

    public init(configuration: LoggedClientConfiguration = try! LoggedClientConfiguration(), sender: any LoggedBatchSender) {
        self.configuration = configuration
        self.sender = sender
    }

    public var bufferedCount: Int { queue.count }

    public func logEvent(_ event: [String: LoggedJSONValue]) async throws {
        guard !closing, !closed else { throw LoggedSDKError.clientClosed }
        let normalized = try Self.normalize(event, environment: configuration.environment)
        let size = try Self.serialize([normalized]).count
        guard size <= configuration.maxBatchBytes else {
            throw LoggedValidationError(code: "REQUEST_TOO_LARGE", message: "Event exceeds the configured request byte limit.")
        }
        guard queue.count < configuration.maxQueueSize else {
            throw LoggedSDKError.queueFull(capacity: configuration.maxQueueSize)
        }
        queue.append(normalized)
        if Self.selectBatch(queue, batchSize: configuration.batchSize, maxBytes: configuration.maxBatchBytes).count < queue.count ||
            queue.count >= configuration.batchSize {
            try await drain()
        }
    }

    public func log(_ level: String, message: String, fields: [String: LoggedJSONValue] = [:]) async throws {
        var event = fields
        event["level"] = .string(level)
        event["message"] = .string(message)
        try await logEvent(event)
    }

    public func info(_ message: String, fields: [String: LoggedJSONValue] = [:]) async throws {
        try await log("info", message: message, fields: fields)
    }

    public func error(_ message: String, fields: [String: LoggedJSONValue] = [:]) async throws {
        try await log("error", message: message, fields: fields)
    }

    public func capture(_ error: Error, fields: [String: LoggedJSONValue] = [:]) async throws {
        let description = String(describing: error)
        let stack = Thread.callStackSymbols.joined(separator: "\n")
        var event = fields
        event["level"] = .string("error")
        event["message"] = .string(description)
        event["stack"] = .string(stack)
        event["exception"] = .object([
            "name": .string(String(describing: type(of: error))),
            "message": .string(description),
            "stack": .string(stack),
        ])
        try await logEvent(event)
    }

    public func flush() async throws {
        guard !closing, !closed else { throw LoggedSDKError.clientClosed }
        try await drain()
    }

    public func close() async throws {
        guard !closed else { return }
        guard !closing else { throw LoggedSDKError.clientClosed }
        closing = true
        do {
            try await drain()
            closed = true
            closing = false
        } catch {
            closing = false
            throw error
        }
    }

    private func drain() async throws {
        if let activeDrain {
            try await activeDrain.value
            return
        }
        let task = Task { try await self.performDrain() }
        activeDrain = task
        defer { activeDrain = nil }
        try await task.value
    }

    private func performDrain() async throws {
        var rejected: [LoggedRejectedEvent] = []
        while !queue.isEmpty {
            if pending == nil {
                let events = Self.selectBatch(queue, batchSize: configuration.batchSize, maxBytes: configuration.maxBatchBytes)
                guard !events.isEmpty else {
                    throw LoggedValidationError(code: "REQUEST_TOO_LARGE", message: "A buffered event cannot fit in the configured request size.")
                }
                pending = PendingBatch(body: try Self.serialize(events), idempotencyKey: "ios_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased())", events: events)
            }
            guard let batch = pending else { continue }
            let response = try await deliver(batch)
            let envelope: SuccessEnvelope
            do {
                envelope = try JSONDecoder().decode(SuccessEnvelope.self, from: response.body)
            } catch {
                throw LoggedSDKError.protocolViolation("successful response is not valid v2 JSON.")
            }
            guard envelope.success,
                  envelope.accepted >= 0,
                  envelope.queued >= 0,
                  envelope.queued <= envelope.accepted,
                  envelope.rejected >= 0,
                  envelope.rejectedEvents.count == envelope.rejected,
                  envelope.accepted + envelope.rejected == batch.events.count,
                  Set(envelope.rejectedEvents.map(\.index)).count == envelope.rejectedEvents.count,
                  envelope.rejectedEvents.allSatisfy({ (0..<batch.events.count).contains($0.index) }) else {
                throw LoggedSDKError.protocolViolation("response counts or rejected event details do not match the submitted batch.")
            }
            queue.removeFirst(batch.events.count)
            pending = nil
            rejected.append(contentsOf: envelope.rejectedEvents)
        }
        if !rejected.isEmpty {
            throw LoggedSDKError.partialBatch(rejectedEvents: rejected)
        }
    }

    private func deliver(_ batch: PendingBatch) async throws -> LoggedBatchResponse {
        for attempt in 0...configuration.maxRetries {
            let response: LoggedBatchResponse
            do {
                response = try await sender.send(batch: batch.body, idempotencyKey: batch.idempotencyKey)
            } catch is CancellationError {
                throw LoggedSDKError.delivery(message: "Batch delivery was cancelled.")
            } catch {
                if attempt >= configuration.maxRetries {
                    throw LoggedSDKError.delivery(message: "Unable to deliver batch after \(attempt + 1) attempt(s).")
                }
                try await pause(for: backoff(attempt, retryAfter: nil))
                continue
            }

            if (200..<300).contains(response.statusCode) { return response }
            let retryable = Self.retryableStatuses.contains(response.statusCode)
            let apiError = Self.parseAPIError(response)
            if !retryable || attempt >= configuration.maxRetries {
                if !retryable {
                    queue.removeFirst(batch.events.count)
                    pending = nil
                }
                throw LoggedSDKError.api(
                    status: response.statusCode,
                    code: apiError.code,
                    message: apiError.message,
                    retryable: retryable,
                    droppedEvents: retryable ? [] : batch.events.map(LoggedEvent.init)
                )
            }
            try await pause(for: backoff(attempt, retryAfter: Self.header("Retry-After", in: response.headers)))
        }
        throw LoggedSDKError.delivery(message: "Unable to deliver batch after exhausting retries.")
    }

    private func backoff(_ attempt: Int, retryAfter: String?) -> TimeInterval {
        if let retryAfter {
            if let seconds = Double(retryAfter), seconds.isFinite {
                return min(configuration.retryMaxDelay, max(0, seconds))
            }
            let formatter = DateFormatter()
            formatter.locale = Locale(identifier: "en_US_POSIX")
            formatter.timeZone = TimeZone(secondsFromGMT: 0)
            formatter.dateFormat = "EEE',' dd MMM yyyy HH':'mm':'ss z"
            if let date = formatter.date(from: retryAfter) {
                return min(configuration.retryMaxDelay, max(0, date.timeIntervalSinceNow))
            }
        }
        let exponential = min(configuration.retryMaxDelay, configuration.retryBaseDelay * pow(2, Double(attempt)))
        return min(configuration.retryMaxDelay, exponential * (0.75 + Double.random(in: 0...0.5)))
    }

    private func pause(for seconds: TimeInterval) async throws {
        guard seconds > 0 else { return }
        try await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
    }

    private static func normalize(_ input: [String: LoggedJSONValue], environment: String?) throws -> [String: LoggedJSONValue] {
        var event = redact(.object(input)).objectValue ?? [:]
        guard let level = event["level"]?.stringValue, levels.contains(level) else {
            throw LoggedValidationError(code: "INVALID_LOG_LEVEL", message: "Field 'level' must be a supported log level.")
        }
        guard let message = event["message"]?.stringValue, !message.isEmpty else {
            throw LoggedValidationError(code: "INVALID_MESSAGE", message: "Field 'message' must be a non-empty string.")
        }
        try checkString(message, field: "message", limit: 10_240)

        if let eventId = event["eventId"] {
            guard let value = eventId.stringValue, !value.isEmpty else {
                throw LoggedValidationError(code: "INVALID_EVENT_ID", message: "Field 'eventId' must be a non-empty string.")
            }
            try checkString(value, field: "eventId", limit: 128, code: "INVALID_EVENT_ID")
        } else {
            event["eventId"] = .string("evt_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased())")
        }

        if let timestampValue = event["timestamp"] {
            guard let timestamp = timestampValue.stringValue,
                  let parsed = parseTimestamp(timestamp),
                  parsed <= Date().addingTimeInterval(300) else {
                throw LoggedValidationError(code: "INVALID_TIMESTAMP", message: "Field 'timestamp' must be a valid ISO-8601 timestamp no more than 5 minutes in the future.")
            }
            event["timestamp"] = .string(formatTimestamp(parsed))
        } else {
            event["timestamp"] = .string(formatTimestamp(Date()))
        }

        if event["environment"] == nil || event["environment"] == .null {
            if let environment { event["environment"] = .string(environment) }
        }
        if let value = event["environment"], value != .null,
           !["development", "staging", "production"].contains(value.stringValue ?? "") {
            throw LoggedValidationError(code: "INVALID_ENVIRONMENT", message: "Field 'environment' must be development, staging, or production.")
        }
        if event["source"] == nil || event["source"] == .null { event["source"] = .string("client") }

        for (field, limit) in stringLimits {
            guard let value = event[field], value != .null else { continue }
            guard let text = value.stringValue else {
                throw LoggedValidationError(code: "INVALID_FIELD", message: "Field '\(field)' must be a string.")
            }
            try checkString(text, field: field, limit: limit)
        }
        for (field, limit) in objectLimits {
            guard let value = event[field], value != .null else { continue }
            guard case .object = value else {
                throw LoggedValidationError(code: "INVALID_FIELD", message: "Field '\(field)' must be a JSON object.")
            }
            if try serialize(value).count > limit {
                throw LoggedValidationError(code: "FIELD_TOO_LARGE", message: "Field '\(field)' exceeds its serialized UTF-8 limit.")
            }
        }
        _ = try serialize(.object(event))
        return event
    }

    private static func checkString(_ value: String, field: String, limit: Int, code: String = "FIELD_TOO_LARGE") throws {
        if value.utf8.count > limit {
            throw LoggedValidationError(code: code, message: "Field '\(field)' exceeds its UTF-8 byte limit.")
        }
    }

    private static func selectBatch(_ queue: [[String: LoggedJSONValue]], batchSize: Int, maxBytes: Int) -> [[String: LoggedJSONValue]] {
        var selected: [[String: LoggedJSONValue]] = []
        for event in queue.prefix(batchSize) {
            let candidate = selected + [event]
            guard let body = try? serialize(candidate), body.count <= maxBytes else { break }
            selected = candidate
        }
        return selected
    }

    private static func serialize(_ events: [[String: LoggedJSONValue]]) throws -> Data {
        try serialize(.object(["events": .array(events.map(LoggedJSONValue.object))]))
    }

    private static func serialize(_ value: LoggedJSONValue) throws -> Data {
        do {
            return try JSONSerialization.data(withJSONObject: value.foundationValue, options: [.fragmentsAllowed, .sortedKeys])
        } catch {
            throw LoggedValidationError(code: "INVALID_EVENT", message: "Event cannot be encoded as JSON.")
        }
    }

    private static func parseTimestamp(_ value: String) -> Date? {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = formatter.date(from: value) { return date }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: value)
    }

    private static func formatTimestamp(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        return formatter.string(from: date)
    }

    private static func parseAPIError(_ response: LoggedBatchResponse) -> (code: String?, message: String) {
        let envelope = try? JSONDecoder().decode(APIErrorEnvelope.self, from: response.body)
        return (envelope?.error?.code, envelope?.error?.message ?? "Request failed with HTTP \(response.statusCode).")
    }

    private static func header(_ name: String, in headers: [String: String]) -> String? {
        headers.first { $0.key.caseInsensitiveCompare(name) == .orderedSame }?.value
    }

    private static func redact(_ value: LoggedJSONValue) -> LoggedJSONValue {
        switch value {
        case .string(let text):
            var result = text
            for (pattern, replacement) in tokenPatterns {
                result = result.replacingOccurrences(of: pattern, with: replacement, options: [.regularExpression, .caseInsensitive])
            }
            return .string(result)
        case .array(let values):
            return .array(values.map(redact))
        case .object(let values):
            var redacted: [String: LoggedJSONValue] = [:]
            for pair in values {
                let (key, value) = pair
                let normalizedKey = key.lowercased().filter(\.isLetterOrNumber)
                let range = NSRange(normalizedKey.startIndex..., in: normalizedKey)
                redacted[key] = sensitiveKey.firstMatch(in: normalizedKey, range: range) == nil
                    ? redact(value)
                    : .string("[REDACTED]")
            }
            return .object(redacted)
        default:
            return value
        }
    }
}

private extension LoggedJSONValue {
    var stringValue: String? {
        guard case .string(let value) = self else { return nil }
        return value
    }

    var objectValue: [String: LoggedJSONValue]? {
        guard case .object(let value) = self else { return nil }
        return value
    }
}

private extension Character {
    var isLetterOrNumber: Bool { isLetter || isNumber }
}
