# Logged Java/Kotlin SDK

Kotlin/JVM client for the Logged v2 ingestion endpoint. The library uses the JDK
`HttpClient` and has no runtime dependencies. Java can call the same API.

## Install

Include this project as a Gradle project dependency, or publish the `site.oheo.logged`
artifact using your normal release workflow. The Gradle build uses Kotlin/JVM and
requires JDK 17 or newer. No Gradle wrapper is included.

## Kotlin

```kotlin
import site.oheo.logged.LoggedClient

val config = LoggedClient.Config.builder()
    .environment("production")
    .baseUrl("https://logged.oheo.site") // default; a path prefix is preserved
    .timeout(java.time.Duration.ofSeconds(10))
    .build()

LoggedClient(System.getenv("LOGGED_API_KEY"), config).use { logged ->
    logged.info("Checkout completed", mapOf("orderId" to "ord_123"))
    try {
        chargePayment()
    } catch (error: RuntimeException) {
        logged.captureException(error)
    }
    logged.flush()
}
```

See [`examples/JavaExample.java`](examples/JavaExample.java) for Java usage.

## Behavior

- Sends canonical `{"events":[...]}` UTF-8 JSON batches to `POST /api/v2/logs`.
- Sends bearer authorization, JSON content negotiation, an idempotency key, and
  `X-Logged-SDK` / `X-Logged-SDK-Version` identification headers.
- Defaults to `https://logged.oheo.site`; custom HTTP(S) base URLs can include a
  path prefix. URL credentials, query strings, and fragments are rejected.
- Defaults to 100 events, 256 KiB serialized request bodies, a bounded 1,000-event
  queue, 100 ms automatic flushes, and a 10-second HTTP timeout. Configure limits,
  retries, environment, auto-flush, and background error handling with
  `LoggedClient.Config.builder()`.
- `logEvent` validates the v2 event fields and limits, generates missing event IDs
  and UTC millisecond timestamps, defaults source to `server`, and redacts common
  secret fields and inline tokens. `captureException` includes exception and stack
  data.
- A full queue throws `QueueFullException` without discarding buffered events.
  `flush()` and `close()` deliver queued events; retryable failures retain the
  identical serialized batch and idempotency key. A permanent API error reports
  dropped events, and partial rejections raise `PartialBatchException` after
  acknowledging the response.
- Retries cover network failures and HTTP 408, 425, 429, 500, 502, 503, and 504,
  use bounded exponential jitter, and honor `Retry-After`. Redirects are not
  followed, so credentials cannot be forwarded to another origin.

## Tests

`./gradlew test` is not available because no wrapper is included. With Gradle
installed, run `gradle test` from this directory. Tests read all fixtures in
`../../conformance/v2/` and use JDK local HTTP servers for batching, retries,
rejections, queue limits, and redirect handling.
