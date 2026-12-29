# Logged .NET SDK

The .NET 8 client sends events to the Logged v2 API with `HttpClient` and
`System.Text.Json`; it has no runtime NuGet dependencies. The source and
executable test project are in this directory and are not published by this
change.

## Quick start

```csharp
using Logged;

var client = new LoggedClient(LoggedClientOptions.FromEnvironment());
try
{
    await client.InfoAsync("service started", new
    {
        service = "checkout",
        traceId = "trace_123"
    });

    try
    {
        await ProcessPaymentAsync();
    }
    catch (Exception exception)
    {
        await client.CaptureExceptionAsync(exception, new { operation = "payment" });
    }

    await client.FlushAsync();
}
finally
{
    await client.CloseAsync();
}
```

Or use `await using var client = new LoggedClient(options);`. The
`Example/` directory contains a minimal ASP.NET Core app, including
exception capture and graceful flush at shutdown.

## Configuration and delivery

`LoggedClientOptions` supports:

| Property | Default | Description |
| --- | --- | --- |
| `ApiKey` | Required | Trusted server-side project API key. |
| `BaseUrl` | `https://logged.oheo.site` | Hosted or self-hosted HTTP(S) URL. A path prefix is preserved and `/api/v2/logs` appended. |
| `Environment` | Empty | `development`, `staging`, or `production`, applied when an event does not specify one. |
| `Timeout` | 10 seconds | Per-request timeout. |
| `BatchSize` | 100 | Maximum events per request (1–100). |
| `MaxBatchBytes` | 262144 | UTF-8 envelope size limit. |
| `MaxQueueSize` | 1000 | Bounded local queue capacity. |
| `FlushInterval` | 100 ms | Delay before flushing a partial batch; zero disables timer flushing. |
| `MaxRetries` | 3 | Retries after network failures and HTTP 408, 425, 429, 500, 502, 503, or 504. |
| `RetryBaseDelay` / `RetryMaxDelay` | 250 ms / 5 seconds | Exponential backoff with jitter; `Retry-After` is capped by the maximum. |
| `OnError` | None | Optional observer for background timer-flush errors. |

`LoggedClientOptions.FromEnvironment()` reads `LOGGED_API_KEY`,
`LOGGED_BASE_URL`, `LOGGED_ENVIRONMENT`, and `LOGGED_TIMEOUT_MS`. The API key
must remain on trusted server code; this SDK is not for browser applications.

The client normalizes timestamps to UTC, validates the v2 core field limits,
and redacts common secret keys and token-like strings. Event levels are
`log`, `debug`, `info`, `success`, `warn`, and `error`. `LogAsync` accepts a
`LoggedEvent` for additional fields. `CaptureExceptionAsync` includes the
exception type, message, and stack.

The queue never silently drops events: a full queue throws
`LoggedQueueFullException`. Observe failures from log methods, `FlushAsync`,
and `CloseAsync`. Network and retryable HTTP failures retain the exact
serialized request bytes and idempotency key for the next retry/flush.
Permanent API failures throw `LoggedApiException` with the failed events in
`DroppedEvents`. A successful partial acceptance throws
`LoggedPartialBatchException` with rejected event details. Redirects are not
followed, so bearer credentials are never forwarded to redirect destinations.

## Checks

`Tests/` is a dependency-free executable test project. It includes local copies
of the v2 conformance fixtures and checks serialization, retry identity,
partial failures, validation, queue behavior, and redaction. With the .NET 8
SDK installed, run:

```powershell
dotnet run --project packages/dotnet/Tests/Logged.Tests.csproj
```

The test project was authored but not run in the current environment because
the .NET SDK is unavailable.
