# Logged Go SDK

The Go client sends events to the Logged v2 API using only the Go standard
library. Go 1.23 or later is required. This source package is not published
yet.

From the repository root, initialize the package with:

```bash
cd packages/go
go test ./...
```

## Quick start

```go
package main

import (
	"log"
	"os"

	logged "github.com/Alabiohio/Logged/packages/go"
)

func main() {
	client, err := logged.NewClient(logged.Config{
		APIKey:      os.Getenv("LOGGED_API_KEY"),
		Environment: "production",
	})
	if err != nil {
		log.Fatal(err)
	}
	defer func() {
		if err := client.Close(); err != nil {
			log.Printf("flush Logged events: %v", err)
		}
	}()

	if err := client.Info("service started", map[string]any{
		"metadata": map[string]any{"service": "checkout"},
		"traceId":  "trace_123",
	}); err != nil {
		log.Printf("send Logged event: %v", err)
	}

	if err := processPayment(); err != nil {
		if captureErr := client.CaptureException(err, map[string]any{
			"metadata": map[string]any{"operation": "payment"},
		}); captureErr != nil {
			log.Printf("capture Logged exception: %v", captureErr)
		}
	}

}
```

`Log`, `Debug`, `Info`, `Success`, `Warn`, `Error`, and `LogEvent` are
available. Use `CaptureException(err, fields)` to include the error and current
Go stack. The `fields` map may contain canonical fields such as `metadata`,
`tags`, `contexts`, `traceId`, `release`, and `serverName`.

## Configuration and delivery

`NewClient` accepts a `Config`:

| Field | Default | Description |
| --- | --- | --- |
| `APIKey` | Required | Server project API key. Keep it in trusted server-side code. |
| `BaseURL` | `https://logged.oheo.site` | Hosted URL or self-hosted URL/path prefix. The SDK appends `/api/v2/logs`. |
| `Environment` | Empty | `development`, `staging`, or `production`. |
| `Timeout` | 10 seconds | HTTP timeout per request attempt. |
| `BatchSize` | 100 | Events per request, from 1 to 100. |
| `MaxBatchBytes` | 262144 | Maximum serialized UTF-8 request size. |
| `MaxQueueSize` | 1000 | Bounded local queue capacity. |
| `FlushInterval` | 100 ms | Flush delay for a partial batch. Set `DisableAutoFlush` to true to disable the timer. |
| `MaxRetries` | 3 | Retries after retryable statuses and network failures, up to 10. |
| `DisableRetries` | false | Set true to send once without retrying. |
| `RetryBase` | 250 ms | Initial exponential retry delay. |
| `RetryMax` | 5 seconds | Maximum delay; `Retry-After` is honored up to this limit. |
| `OnError` | Default logger | Receives background timer flush errors. |

Events flush at the count or byte limit, after the partial-batch timer, or when
`Flush()`/`Close()` is called. The client uses synchronous HTTP requests; callers
can safely share a client between goroutines. The queue is bounded:
`ErrQueueFull` reports a full queue without silently dropping existing events.
Network failures and retryable HTTP failures retain the serialized batch and
idempotency key for the next flush. A permanent `APIError` exposes the rejected
batch in `DroppedEvents`; server-side partial rejection returns
`PartialBatchError` with the rejected event details.

`Close()` flushes before shutting down. If delivery fails, it returns the error
and leaves retryable events buffered so the caller may retry. Always observe
errors from `LogEvent`, `Flush`, and `Close`.

## Testing and release status

Shared contract fixtures are in [`../../conformance/v2`](../../conformance/v2/README.md).
Run tests from this directory with `go test ./...`; use `go test -race ./...`
and `go vet ./...` before releases. `go test ./...`, `go vet ./...`, and
`gofmt` have passed, including race testing with CGO enabled. See the
[SDK compatibility matrix](../../docs/sdk-compatibility.md) for current
verification status. Stable release tags use
`packages/go/vMAJOR.MINOR.PATCH`; the workflow checks that the tag matches
`Version`, tests the tagged package, and attests the source archive.
