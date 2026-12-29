import CoreFoundation
import Foundation

public indirect enum LoggedJSONValue: Sendable, Equatable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([LoggedJSONValue])
    case object([String: LoggedJSONValue])

    var foundationValue: Any {
        switch self {
        case .null:
            return NSNull()
        case .bool(let value):
            return value
        case .number(let value):
            return value
        case .string(let value):
            return value
        case .array(let values):
            return values.map(\.foundationValue)
        case .object(let values):
            return values.mapValues(\.foundationValue)
        }
    }

    static func fromFoundation(_ value: Any) throws -> LoggedJSONValue {
        switch value {
        case is NSNull:
            return .null
        case let value as String:
            return .string(value)
        case let value as NSNumber:
            if CFGetTypeID(value) == CFBooleanGetTypeID() {
                return .bool(value.boolValue)
            }
            return .number(value.doubleValue)
        case let values as [Any]:
            return .array(try values.map { try fromFoundation($0) })
        case let values as [String: Any]:
            var result: [String: LoggedJSONValue] = [:]
            for (key, nested) in values {
                result[key] = try fromFoundation(nested)
            }
            return .object(result)
        default:
            throw LoggedValidationError(code: "INVALID_EVENT", message: "Event contains a value that is not JSON serializable.")
        }
    }
}
