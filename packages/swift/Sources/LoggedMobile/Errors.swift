import Foundation

public enum LoggedSDKError: Error, LocalizedError, Sendable {
    case validation(code: String, message: String)
    case queueFull(capacity: Int)
    case clientClosed
    case delivery(message: String)
    case api(status: Int, code: String?, message: String, retryable: Bool, droppedEvents: [LoggedEvent])
    case protocolViolation(String)
    case partialBatch(rejectedEvents: [LoggedRejectedEvent])

    public var errorDescription: String? {
        switch self {
        case .validation(_, let message):
            return message
        case .queueFull(let capacity):
            return "Logged event queue is full (capacity \(capacity))."
        case .clientClosed:
            return "Logged client is closed or closing."
        case .delivery(let message):
            return message
        case .api(let status, let code, let message, _, _):
            return "Logged API returned HTTP \(status)\(code.map { " (\($0))" } ?? ""): \(message)"
        case .protocolViolation(let message):
            return "Invalid response from Logged: \(message)"
        case .partialBatch(let events):
            return "Logged rejected \(events.count) event(s) from a partially accepted batch."
        }
    }
}

public struct LoggedValidationError: Error, LocalizedError, Sendable {
    public let code: String
    public let message: String

    public init(code: String, message: String) {
        self.code = code
        self.message = message
    }

    public var errorDescription: String? { message }
}

public struct LoggedEvent: Sendable, Equatable {
    public let value: [String: LoggedJSONValue]

    public init(_ value: [String: LoggedJSONValue]) {
        self.value = value
    }
}

public struct LoggedRejectedEvent: Sendable, Equatable, Decodable {
    public let index: Int
    public let error: Detail

    public struct Detail: Sendable, Equatable, Decodable {
        public let code: String
        public let message: String
        public let requestId: String?
    }
}

public struct LoggedBatchResponse: Sendable {
    public let statusCode: Int
    public let headers: [String: String]
    public let body: Data

    public init(statusCode: Int, headers: [String: String] = [:], body: Data) {
        self.statusCode = statusCode
        self.headers = headers
        self.body = body
    }
}

public protocol LoggedBatchSender: Sendable {
    func send(batch: Data, idempotencyKey: String) async throws -> LoggedBatchResponse
}
