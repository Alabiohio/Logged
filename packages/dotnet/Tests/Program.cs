using System.Net;
using System.Text;
using System.Text.Json;
using Logged;

await ConformanceFixtures();
await CoreValidationAndUtc();
await BatchAndRetry();
await RetainsFailedBatch();
await PartialAndValidation();
await QueueAndCapture();
Console.WriteLine("All Logged .NET SDK checks passed.");

static async Task ConformanceFixtures()
{
    using var document = JsonDocument.Parse(await ReadFixture("valid/single-event.json"));
    var single = DeserializeFixtureEvent(document.RootElement.GetRawText());
    using var handler = new QueueHandler(_ => Success(1));
    await using var client = new LoggedClient(new LoggedClientOptions
    {
        ApiKey = "test-key", FlushInterval = TimeSpan.Zero
    }, handler);
    await client.LogAsync(single);
    await client.FlushAsync();
    Assert(handler.Requests.Count == 1, "single fixture should be submitted");
    Assert(handler.Requests[0].Body.Contains("\"eventId\":\"evt_checkout_01\"", StringComparison.Ordinal), "fixture event ID is preserved");

    using var batch = JsonDocument.Parse(await ReadFixture("valid/batch.json"));
    Assert(batch.RootElement.GetProperty("events").GetArrayLength() == 2, "batch fixture should contain two events");
    using var batchHandler = new QueueHandler(_ => Success(2));
    await using (var batchClient = new LoggedClient(new LoggedClientOptions
    {
        ApiKey = "test-key", FlushInterval = TimeSpan.Zero
    }, batchHandler))
    {
        foreach (var eventElement in batch.RootElement.GetProperty("events").EnumerateArray())
            await batchClient.LogAsync(DeserializeFixtureEvent(eventElement.GetRawText()));
        await batchClient.FlushAsync();
        using var submittedBatch = JsonDocument.Parse(batchHandler.Requests.Single().Body);
        Assert(submittedBatch.RootElement.GetProperty("events").GetArrayLength() == 2,
            "valid batch fixture should be submitted as two events");
        Assert(submittedBatch.RootElement.GetProperty("events")[0].GetProperty("eventId").GetString() == "evt_batch_01",
            "valid batch fixture event ID should be preserved");
    }

    using var partial = JsonDocument.Parse(await ReadFixture("invalid/partial-batch.json"));
    Assert(partial.RootElement.GetProperty("events")[1].GetProperty("level").GetString() == "critical", "partial fixture retains invalid event");
    await client.LogAsync(DeserializeFixtureEvent(
        partial.RootElement.GetProperty("events")[0].GetRawText()));
    try
    {
        await client.LogAsync(DeserializeFixtureEvent(
            partial.RootElement.GetProperty("events")[1].GetRawText()));
        throw new Exception("Invalid event from partial-batch fixture was accepted.");
    }
    catch (LoggedValidationException error) { Assert(error.Code == "INVALID_LOG_LEVEL", "partial fixture validation code"); }
    await client.FlushAsync();

    using var invalid = JsonDocument.Parse(await ReadFixture("invalid/invalid-timestamp.json"));
    var invalidEvent = DeserializeFixtureEvent(invalid.RootElement.GetRawText());
    try { await client.LogAsync(invalidEvent); throw new Exception("Invalid timestamp was accepted."); }
    catch (LoggedValidationException error) { Assert(error.Code == "INVALID_TIMESTAMP", "invalid fixture error code"); }
}

static Task<string> ReadFixture(string path) =>
    File.ReadAllTextAsync(Path.Combine(AppContext.BaseDirectory, "Fixtures", path.Replace('/', Path.DirectorySeparatorChar)));

static LoggedEvent DeserializeFixtureEvent(string json) =>
    JsonSerializer.Deserialize<LoggedEvent>(json, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;

static async Task CoreValidationAndUtc()
{
    using var handler = new QueueHandler(_ => Success(1));
    await using var client = new LoggedClient(new LoggedClientOptions
    {
        ApiKey = "test-key", FlushInterval = TimeSpan.Zero
    }, handler);
    try
    {
        await client.InfoAsync(new string('\u00e9', 5121));
        throw new Exception("Oversized UTF-8 message was accepted.");
    }
    catch (LoggedValidationException error) { Assert(error.Code == "FIELD_TOO_LARGE", "UTF-8 message limit"); }
    await client.LogAsync(new LoggedEvent
    {
        Level = "info",
        Message = "UTC normalization",
        Timestamp = "2026-12-26T19:00:00+02:00"
    });
    await client.FlushAsync();
    Assert(handler.Requests[0].Body.Contains("\"timestamp\":\"2026-12-26T17:00:00.000Z\"", StringComparison.Ordinal),
        "offset timestamp should be normalized to UTC milliseconds");
}

static async Task BatchAndRetry()
{
    using var handler = new QueueHandler(attempt => attempt == 1
        ? new HttpResponseMessage(HttpStatusCode.ServiceUnavailable)
        {
            Headers = { RetryAfter = new System.Net.Http.Headers.RetryConditionHeaderValue(TimeSpan.Zero) },
            Content = JsonContent("{\"error\":{\"code\":\"UNAVAILABLE\",\"message\":\"retry\"}}")
        }
        : Success(2));
    await using var client = new LoggedClient(new LoggedClientOptions
    {
        ApiKey = "test-key",
        BaseUrl = "https://example.test/prefix/",
        BatchSize = 2,
        FlushInterval = TimeSpan.Zero,
        RetryBaseDelay = TimeSpan.Zero,
        RetryMaxDelay = TimeSpan.Zero
    }, handler);
    await client.InfoAsync("first", new { traceId = "trace-1" });
    await client.InfoAsync("second");
    Assert(handler.Requests.Count == 2, "retry should submit twice");
    var first = handler.Requests[0];
    var second = handler.Requests[1];
    Assert(first.Uri == "https://example.test/prefix/api/v2/logs", "custom URL prefix should be retained");
    Assert(first.Headers["Authorization"] == "Bearer test-key", "bearer header");
    Assert(first.Headers["X-Logged-SDK"] == "logged-sdk-dotnet", "SDK header");
    Assert(first.Headers["X-Logged-SDK-Version"] == "0.1.0", "version header");
    Assert(first.Headers["Idempotency-Key"] == second.Headers["Idempotency-Key"], "retry retains idempotency key");
    Assert(first.Body == second.Body, "retry retains identical bytes");
    using var envelope = JsonDocument.Parse(first.Body);
    Assert(envelope.RootElement.GetProperty("events").GetArrayLength() == 2, "request uses canonical batch envelope");
}

static async Task PartialAndValidation()
{
    using var handler = new QueueHandler(_ => new HttpResponseMessage(HttpStatusCode.Accepted)
    {
        Content = JsonContent("{\"success\":true,\"accepted\":1,\"queued\":1,\"rejected\":1,\"rejectedEvents\":[{\"index\":1,\"error\":{\"code\":\"INVALID_LOG_LEVEL\",\"message\":\"bad\"}}]}")
    });
    await using var client = new LoggedClient(new LoggedClientOptions
    {
        ApiKey = "test-key", BatchSize = 2, FlushInterval = TimeSpan.Zero
    }, handler);
    await client.InfoAsync("valid");
    try { await client.LogAsync(new LoggedEvent { Level = "invalid", Message = "invalid" }); }
    catch (LoggedValidationException) { }
    try { await client.InfoAsync("second valid"); throw new Exception("Partial rejection was not surfaced."); }
    catch (LoggedPartialBatchException error) { Assert(error.RejectedEvents.Count == 1, "rejected event details are available"); }
}

static async Task RetainsFailedBatch()
{
    using var handler = new QueueHandler(attempt => attempt == 1
        ? new HttpResponseMessage(HttpStatusCode.ServiceUnavailable)
        {
            Content = JsonContent("{\"error\":{\"code\":\"UNAVAILABLE\",\"message\":\"retry\"}}")
        }
        : Success(1));
    await using var client = new LoggedClient(new LoggedClientOptions
    {
        ApiKey = "test-key", BatchSize = 1, FlushInterval = TimeSpan.Zero, MaxRetries = 0
    }, handler);
    try { await client.InfoAsync("retained"); throw new Exception("Retryable failure was not surfaced."); }
    catch (LoggedApiException error) { Assert(error.Retryable, "503 is retryable"); }
    Assert(client.BufferedCount == 1, "failed retryable request remains buffered");
    await client.FlushAsync();
    Assert(handler.Requests[0].Body == handler.Requests[1].Body, "a later flush reuses identical bytes");
    Assert(handler.Requests[0].Headers["Idempotency-Key"] == handler.Requests[1].Headers["Idempotency-Key"],
        "a later flush reuses the idempotency key");
}

static async Task QueueAndCapture()
{
    using var handler = new QueueHandler(_ => new HttpResponseMessage(HttpStatusCode.BadRequest)
    {
        Content = JsonContent("{\"error\":{\"code\":\"UNAVAILABLE\",\"message\":\"retry\"}}")
    });
    await using var client = new LoggedClient(new LoggedClientOptions
    {
        ApiKey = "test-key", MaxQueueSize = 1, MaxRetries = 0, FlushInterval = TimeSpan.Zero
    }, handler);
    await client.InfoAsync("queued");
    try { await client.WarnAsync("overflow"); throw new Exception("Queue overflow was silently accepted."); }
    catch (LoggedQueueFullException) { }
    try { await client.FlushAsync(); throw new Exception("Permanent API failure was not surfaced."); }
    catch (LoggedApiException error) { Assert(error.DroppedEvents.Count == 1, "permanent error exposes dropped events"); }
    Assert(client.BufferedCount == 0, "permanent HTTP error removes and reports the failed batch");

    var safe = LoggedEventNormalizerProbe("password", "do-not-send");
    using var captureHandler = new QueueHandler(_ => Success(2));
    await using var captureClient = new LoggedClient(new LoggedClientOptions
    {
        ApiKey = "test-key", FlushInterval = TimeSpan.Zero
    }, captureHandler);
    await captureClient.LogAsync(safe);
    await captureClient.CaptureExceptionAsync(new InvalidOperationException("captured failure"));
    await captureClient.FlushAsync();
    Assert(!captureHandler.Requests[0].Body.Contains("do-not-send", StringComparison.Ordinal), "sensitive metadata must be redacted");
    Assert(captureHandler.Requests[0].Body.Contains("\"stack\":", StringComparison.Ordinal) &&
        captureHandler.Requests[0].Body.Contains("\"exception\":", StringComparison.Ordinal),
        "exception capture should include stack and exception details");
}

static LoggedEvent LoggedEventNormalizerProbe(string key, string value) =>
    new() { Level = "info", Message = "redaction", Metadata = new Dictionary<string, object?> { [key] = value } };

static HttpResponseMessage Success(int accepted) => new(HttpStatusCode.Accepted)
{
    Content = JsonContent($"{{\"success\":true,\"accepted\":{accepted},\"queued\":{accepted},\"rejected\":0,\"rejectedEvents\":[]}}")
};

static StringContent JsonContent(string json) => new(json, Encoding.UTF8, "application/json");

static void Assert(bool condition, string message)
{
    if (!condition) throw new Exception("Assertion failed: " + message);
}

sealed class QueueHandler(Func<int, HttpResponseMessage> respond) : HttpMessageHandler
{
    private int _attempt;
    public List<CapturedRequest> Requests { get; } = [];

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var body = await request.Content!.ReadAsStringAsync(cancellationToken);
        Requests.Add(new CapturedRequest(
            request.RequestUri!.ToString(),
            body,
            request.Headers.ToDictionary(pair => pair.Key, pair => string.Join(",", pair.Value), StringComparer.OrdinalIgnoreCase)));
        return respond(++_attempt);
    }
}

sealed record CapturedRequest(string Uri, string Body, Dictionary<string, string> Headers);
