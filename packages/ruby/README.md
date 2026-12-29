# Logged Ruby SDK

Dependency-free Ruby client for the Logged v2 ingestion API. Ruby 3.1 or later
is required. The gem is not published.

```ruby
require "logged_sdk"

client = LoggedSDK::Client.new(
  api_key: ENV.fetch("LOGGED_API_KEY"),
  environment: "production"
)

begin
  client.info("Application started", metadata: { service: "checkout" })
  process_payment
rescue StandardError => error
  client.capture_exception(error, metadata: { operation: "payment" })
  raise
ensure
  client.close
end
```

In Rails, initialize one client for the application process, for example in an
initializer, and close it during application shutdown:

```ruby
# config/initializers/logged.rb
Rails.application.config.x.logged = LoggedSDK::Client.new(
  api_key: ENV.fetch("LOGGED_API_KEY"),
  environment: (Rails.env.production? ? "production" : (Rails.env.development? ? "development" : nil))
)
```

Use the client from application code as
`Rails.application.config.x.logged.info("...")`. Only `development`,
`staging`, and `production` are valid environment values; map Rails-specific
environment names before passing them.

## Client configuration

| Option | Default | Description |
| --- | --- | --- |
| `api_key` | `LOGGED_API_KEY` | Required server-side project API key. Never expose it in browser code. |
| `base_url` | `LOGGED_BASE_URL` or `https://logged.oheo.site` | Hosted URL or self-hosted URL/path prefix. The SDK appends `/api/v2/logs`. |
| `environment` | `LOGGED_ENVIRONMENT` or unset | `development`, `staging`, or `production`; applied when an event does not specify one. |
| `timeout` | `LOGGED_TIMEOUT` or 10 seconds | Per-attempt HTTP timeout. |
| `batch_size` | 100 | Events per request, from 1 to 100. |
| `max_batch_bytes` | 262144 | Maximum serialized UTF-8 request size. |
| `max_queue_size` | 1000 | Bounded local queue capacity. |
| `flush_interval` | 0.1 seconds | Flush delay for a partial batch; `0` disables timer flushing. |
| `max_retries` | 3 | Retries after network failures and HTTP 408, 425, 429, 500, 502, 503, or 504. |
| `retry_base_delay` | 0.25 seconds | Initial exponential delay before jitter. |
| `retry_max_delay` | 5 seconds | Maximum delay; `Retry-After` is honored up to this limit. |

Use `log`, `debug`, `info`, `success`, `warn`/`warning`, `error`, or
`log_event` with an event hash. Event IDs are generated when absent and
timestamps are normalized to UTC milliseconds. Batches use the canonical
`{"events":[...]}` envelope and stable idempotency keys across retries.
`flush` sends buffered events; `close` flushes and then closes the client.
`buffered_count` reports queued events. A full queue raises `QueueFullError`
without silently dropping events.

Retryable delivery errors retain the exact pending request for a later flush.
Permanent API errors expose `status`, `code`, and `dropped_events`; partially
rejected batches raise `PartialBatchError` with `rejected_events`. Secret-like
object keys, token strings, and occurrences of the configured API key are
redacted before serialization. `capture_exception` adds exception details and
its Ruby backtrace.

## Tests

Run the standard-library Minitest suite from this directory:

```sh
ruby -Ilib test/test_client.rb
```

The suite includes all shared `conformance/v2/` fixtures and client delivery,
retry, batching, redaction, and lifecycle cases.
