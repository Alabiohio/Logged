using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Logged;

internal static partial class LoggedEventNormalizer
{
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);
    internal static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull,
        Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        WriteIndented = false
    };

    private static readonly HashSet<string> Levels = ["log", "debug", "info", "success", "warn", "error"];
    private static readonly HashSet<string> Environments = ["development", "staging", "production"];
    private static readonly Dictionary<string, int> StringLimits = new()
    {
        ["source"] = 64, ["url"] = 2048, ["pathname"] = 2048, ["stack"] = 51200,
        ["release"] = 256, ["serverName"] = 256, ["traceId"] = 256, ["spanId"] = 256,
        ["transaction"] = 256
    };
    private static readonly Dictionary<string, int> ObjectLimits = new()
    {
        ["metadata"] = 51200, ["tags"] = 16384, ["contexts"] = 16384, ["exception"] = 51200
    };
    private static readonly HashSet<string> CanonicalNames = new(StringComparer.Ordinal)
    {
        "eventId", "level", "message", "timestamp", "environment", "source", "metadata", "tags",
        "contexts", "url", "pathname", "stack", "release", "serverName", "traceId", "spanId",
        "transaction", "exception"
    };

    internal static JsonObject Normalize(LoggedEvent input, string? defaultEnvironment)
    {
        ArgumentNullException.ThrowIfNull(input);
        JsonObject value;
        try
        {
            value = JsonSerializer.SerializeToNode(input, JsonOptions) as JsonObject
                ?? throw new JsonException("Event must serialize as a JSON object.");
        }
        catch (Exception exception) when (exception is JsonException or NotSupportedException or EncoderFallbackException)
        {
            throw new LoggedValidationException("INVALID_EVENT", "Event cannot be encoded as JSON.");
        }

        foreach (var key in input.AdditionalFields.Keys)
            if (CanonicalNames.Contains(key))
                throw new LoggedValidationException("INVALID_EVENT", "Additional fields cannot override canonical event fields.", key);

        Redact(value);
        var level = GetString(value, "level");
        if (level is null || !Levels.Contains(level))
            throw new LoggedValidationException("INVALID_LOG_LEVEL", "must be one of log, debug, info, success, warn, or error.", "level");
        var message = GetString(value, "message");
        if (string.IsNullOrEmpty(message))
            throw new LoggedValidationException("INVALID_MESSAGE", "must be a non-empty string.", "message");
        CheckString(message, 10240, "message", "FIELD_TOO_LARGE");

        var eventId = GetString(value, "eventId");
        if (value.ContainsKey("eventId") && (eventId is null || eventId.Length == 0))
            throw new LoggedValidationException("INVALID_EVENT_ID", "must be a non-empty string of at most 128 UTF-8 bytes.", "eventId");
        if (eventId is not null)
            CheckString(eventId, 128, "eventId", "INVALID_EVENT_ID");

        if (value.TryGetPropertyValue("timestamp", out var timestampNode))
        {
            var timestamp = timestampNode is JsonValue timestampValue && timestampValue.TryGetValue<string>(out var timestampText)
                ? timestampText
                : null;
            if (timestamp is null || !TimestampPattern().IsMatch(timestamp) ||
                !DateTimeOffset.TryParse(timestamp, System.Globalization.CultureInfo.InvariantCulture,
                    System.Globalization.DateTimeStyles.None, out var parsed) ||
                parsed > DateTimeOffset.UtcNow.AddMinutes(5))
                throw new LoggedValidationException("INVALID_TIMESTAMP", "must be a valid ISO-8601 timestamp no more than 5 minutes in the future.", "timestamp");
            value["timestamp"] = parsed.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture);
        }
        else
            value["timestamp"] = DateTimeOffset.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture);

        if (value["eventId"] is null)
            value["eventId"] = "evt_" + Guid.NewGuid().ToString("N");

        if (value["environment"] is null && defaultEnvironment is not null)
            value["environment"] = defaultEnvironment;
        var environment = GetString(value, "environment");
        if (value.TryGetPropertyValue("environment", out var environmentNode) &&
            environmentNode is not null && environment is null)
            throw new LoggedValidationException("INVALID_ENVIRONMENT", "must be development, staging, or production.", "environment");
        if (environment is not null && !Environments.Contains(environment))
            throw new LoggedValidationException("INVALID_ENVIRONMENT", "must be development, staging, or production.", "environment");

        if (value["source"] is null)
            value["source"] = "server";
        foreach (var (field, limit) in StringLimits)
        {
            if (!value.TryGetPropertyValue(field, out var node) || node is null) continue;
            if (node is not JsonValue scalar || !scalar.TryGetValue<string>(out var text))
                throw new LoggedValidationException("INVALID_FIELD", "must be a string.", field);
            CheckString(text, limit, field);
        }

        foreach (var (field, limit) in ObjectLimits)
        {
            if (!value.TryGetPropertyValue(field, out var node) || node is null) continue;
            if (node is not JsonObject)
                throw new LoggedValidationException("INVALID_FIELD", "must be a JSON object.", field);
            if (JsonSerializer.SerializeToUtf8Bytes(node, JsonOptions).Length > limit)
                throw new LoggedValidationException("FIELD_TOO_LARGE", $"exceeds the {limit} byte serialized UTF-8 limit.", field);
        }

        try
        {
            _ = JsonSerializer.SerializeToUtf8Bytes(value, JsonOptions);
        }
        catch (Exception exception) when (exception is JsonException or NotSupportedException or EncoderFallbackException)
        {
            throw new LoggedValidationException("INVALID_EVENT", "Event cannot be encoded as JSON.");
        }
        return value;
    }

    internal static byte[] SerializeBatch(IReadOnlyList<JsonObject> events) =>
        JsonSerializer.SerializeToUtf8Bytes(new BatchEnvelope(events), JsonOptions);

    private static string? GetString(JsonObject value, string key) =>
        value.TryGetPropertyValue(key, out var node) && node is JsonValue scalar && scalar.TryGetValue<string>(out var text) ? text : null;

    private static void CheckString(string value, int limit, string field, string code = "FIELD_TOO_LARGE")
    {
        int size;
        try { size = StrictUtf8.GetByteCount(value); }
        catch (EncoderFallbackException)
        {
            throw new LoggedValidationException("INVALID_FIELD", "contains invalid Unicode.", field);
        }
        if (size > limit)
            throw new LoggedValidationException(code, $"exceeds the {limit} byte UTF-8 limit.", field);
    }

    private static void Redact(JsonNode? node)
    {
        if (node is JsonObject obj)
        {
            foreach (var key in obj.Select(pair => pair.Key).ToArray())
            {
                if (SensitiveKey().IsMatch(NonAlphanumeric().Replace(key.ToLowerInvariant(), "")))
                    obj[key] = "[REDACTED]";
                else
                    Redact(obj[key]);
            }
        }
        else if (node is JsonArray array)
        {
            foreach (var child in array) Redact(child);
        }
        else if (node is JsonValue scalar && scalar.TryGetValue<string>(out var text))
        {
            var redacted = AuthorizationPattern().Replace(text, "$1[REDACTED]");
            redacted = BearerPattern().Replace(redacted, "[REDACTED]");
            redacted = SecretPattern().Replace(redacted, "$1[REDACTED]");
            if (redacted != text)
            {
                var parent = scalar.Parent;
                if (parent is JsonObject parentObject)
                {
                    var property = parentObject.First(pair => ReferenceEquals(pair.Value, scalar)).Key;
                    parentObject[property] = redacted;
                }
                else if (parent is JsonArray parentArray)
                    parentArray[parentArray.IndexOf(scalar)] = redacted;
            }
        }
    }

    private sealed record BatchEnvelope(IReadOnlyList<JsonObject> Events);

    [GeneratedRegex(@"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$", RegexOptions.CultureInvariant)]
    private static partial Regex TimestampPattern();
    [GeneratedRegex(@"(password|passwd|secret|token|apikey|accesstoken|refreshtoken|authorization|bearer|cookie|sessionid|session|jwt|clientsecret|privatekey|credential|auth)", RegexOptions.CultureInvariant)]
    private static partial Regex SensitiveKey();
    [GeneratedRegex(@"[^a-z0-9]", RegexOptions.CultureInvariant)]
    private static partial Regex NonAlphanumeric();
    [GeneratedRegex(@"(?i)(authorization\s*:\s*)(bearer\s*)?([A-Za-z0-9._~+/-]{4,})", RegexOptions.CultureInvariant)]
    private static partial Regex AuthorizationPattern();
    [GeneratedRegex(@"(?i)\bBearer\s+[A-Za-z0-9._~+/-]{4,}", RegexOptions.CultureInvariant)]
    private static partial Regex BearerPattern();
    [GeneratedRegex(@"(?i)((api[_-]?key|client[_-]?secret|secret|token|access[_-]?token|refresh[_-]?token|session[_-]?id|password|passwd|cookie|jwt|authorization|bearer)[\s:=]+)([A-Za-z0-9._~+/-]+(-[A-Za-z0-9._~+/-]+)*)", RegexOptions.CultureInvariant)]
    private static partial Regex SecretPattern();
}
