namespace Logged;

public class LoggedException(string message) : Exception(message) { }

public sealed class LoggedValidationException(string code, string message, string? field = null)
    : LoggedException(field is null ? message : $"Field '{field}': {message}")
{
    public string Code { get; } = code;
    public string? Field { get; } = field;
}

public sealed class LoggedQueueFullException(int capacity)
    : LoggedException($"The Logged event queue is full (capacity {capacity}).")
{
    public int Capacity { get; } = capacity;
}

public sealed class LoggedClientClosedException()
    : LoggedException("The Logged client is closed or closing.") { }

public sealed class LoggedApiException(
    int statusCode,
    string? code,
    string message,
    bool retryable,
    IReadOnlyList<LoggedEvent>? droppedEvents = null)
    : LoggedException($"Logged API returned HTTP {statusCode}{(code is null ? "" : $" ({code})")}: {message}")
{
    public int StatusCode { get; } = statusCode;
    public string? Code { get; } = code;
    public string ApiMessage { get; } = message;
    public bool Retryable { get; } = retryable;
    public IReadOnlyList<LoggedEvent> DroppedEvents { get; } = droppedEvents ?? [];
}

public sealed class LoggedDeliveryException(string message, Exception? innerException = null)
    : Exception(message, innerException) { }

public sealed class LoggedProtocolException(string message)
    : LoggedException("Invalid response from Logged: " + message) { }

public sealed class LoggedPartialBatchException(IReadOnlyList<RejectedEvent> rejectedEvents)
    : LoggedException($"Logged accepted the batch with {rejectedEvents.Count} rejected event(s).")
{
    public IReadOnlyList<RejectedEvent> RejectedEvents { get; } = rejectedEvents;
}
