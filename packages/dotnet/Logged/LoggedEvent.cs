using System.Text.Json.Serialization;

namespace Logged;

public sealed class LoggedEvent
{
    public string? EventId { get; set; }
    public required string Level { get; set; }
    public required string Message { get; set; }
    public string? Timestamp { get; set; }
    public string? Environment { get; set; }
    public string? Source { get; set; }
    public object? Metadata { get; set; }
    public object? Tags { get; set; }
    public object? Contexts { get; set; }
    public string? Url { get; set; }
    public string? Pathname { get; set; }
    public string? Stack { get; set; }
    public string? Release { get; set; }
    public string? ServerName { get; set; }
    public string? TraceId { get; set; }
    public string? SpanId { get; set; }
    public string? Transaction { get; set; }
    public object? Exception { get; set; }

    [JsonExtensionData]
    public Dictionary<string, object?> AdditionalFields { get; set; } = new();
}

public sealed record RejectedEvent(int Index, string? Code, string? Message, string? RequestId);

public sealed record LoggedResponse(
    int Accepted,
    int Queued,
    int Rejected,
    IReadOnlyList<RejectedEvent> RejectedEvents,
    string? RequestId);
