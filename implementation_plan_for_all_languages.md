# Implementation Plan: Support for All Languages

## 1. Objective

Make Logged usable consistently from any application stack while keeping JavaScript, TypeScript, React, and Next.js fully supported.

The implementation will use **one universal v2 ingestion API for every language**. This API is the canonical integration surface and must not be duplicated or forked by language.

Language-specific SDKs are optional clients built on top of that API. They provide local conventions and integrations such as framework middleware, exception capture, batching, and shutdown hooks, but they must all serialize events into the same JSON contract and call the same endpoint.

The implementation will establish:

1. One complete REST API usable directly from every language.
2. One canonical versioned event schema and response format.
3. Official SDK wrappers for the highest-priority server and browser ecosystems.
4. Community SDK conventions for lower-priority languages.
5. Framework-specific examples for automatic setup and error capture.
6. Shared observability fields and behavioral guarantees across SDKs.

“All languages” means universal HTTP/JSON support for every language that can make HTTPS requests. Native SDK coverage is phased because SDK ecosystems have different runtimes and release infrastructure.

### Universal API principle

- There is one canonical ingestion endpoint: `POST /api/v2/logs`.
- The existing `POST /api/v1/logs` endpoint remains available for backward compatibility and will not be changed into the canonical SDK contract.
- There is one authentication method: Bearer API key.
- There is one JSON event contract and one batch envelope.
- There is one set of validation rules, limits, error codes, status codes, and idempotency behavior.
- SDKs do not create backend endpoints or language-specific server APIs.
- SDKs do not change the event contract.
- REST integrations remain fully supported even without an SDK.
- An SDK is considered complete only when it adds value such as local capture, batching, retries, framework integration, or typed APIs while remaining a thin wrapper around the universal API.

### Implementation gate

Do not begin multiple SDK implementations until:

- The v2 OpenAPI specification and JSON Schemas are approved.
- The v1 and v2 compatibility behavior is documented.
- Queue leasing, acknowledgment, retry, dead-letter, and duplicate behavior are implemented.
- The JavaScript/TypeScript SDK passes v2 conformance tests.

Do not publish v2 as a public stable contract until the v2 schema and the queue durability/idempotency milestone are both complete and passing. Existing v1 integrations may remain public while v2 is internal or preview-only.

SDK availability is never a prerequisite for language support. Elixir, Swift, Dart, or any other language can integrate immediately through the documented HTTP contract.

## 2. Current State

### Existing implementation

- Next.js 16 application with PostgreSQL/Neon through Drizzle.
- Public `POST /api/v1/logs` ingestion endpoint.
- API-key authentication by SHA-256 key hash.
- Development, staging, and production API-key environments.
- Single-log and batch ingestion with a 100 KB request limit and 100-log batch limit.
- Log levels: `log`, `debug`, `info`, `success`, `warn`, and `error`.
- Structured `metadata`, `stack`, `source`, `url`, `pathname`, `environment`, and `timestamp`.
- Memory queue adapter and an ingestion worker.
- A Redis queue adapter exists in the repository, but Redis is not part of the initial v2 design.
- Redis scaling, Streams, and migration details are documented separately in [redis_scaling_plan.md](redis_scaling_plan.md).
- Drizzle `log` table with project, level, environment, source, request, stack, and timestamp fields.
- A JavaScript/TypeScript SDK at `packages/sdk`, published as `@oheoco/logged`.
- CJS, ESM, declarations, and browser-global builds.
- Browser auto-capture and console interception.
- Server redaction, SDK-side redaction, and dashboard log viewing.
- REST/API and framework documentation, but no multilingual SDK set.

### Important findings

- The public contract is currently the only practical language-neutral interface.
- The SDK transport endpoint is hardcoded in `packages/sdk/src/transport.ts`.
- The SDK config does not expose `baseUrl`, retry settings, batching settings, or shutdown semantics.
- The REST response is generally asynchronous and currently returns `202`; documentation contains outdated `201` examples.
- The validation contract only allows `server`, `client`, and `edge` sources.
- `timestamp` is accepted only as a string, but SDK implementations and third-party integrations may need more explicit ISO-8601 guidance.
- The current memory/Redis queue can lose logs after dequeue failures because queue state is not durable or transactionally tied to database insertion.
- Batch ingestion does not provide per-item IDs or an idempotency contract.
- The database stores metadata as a JSON text string rather than a PostgreSQL JSON/JSONB column.
- Source-language and runtime fields are not represented consistently.
- SDK browser behavior is not portable to server runtimes.
- Documentation only demonstrates JavaScript ecosystems and cURL.
- The repository has only a focused SDK redaction test suite; ingestion/API contract test coverage is not sufficient for a language SDK matrix.

## 3. Target Architecture

### 3.1 Canonical contract

Every client, SDK, or integration must send the same JSON shape to the ingestion endpoint.

Recommended single event:

```json
{
  "level": "info",
  "message": "Request completed",
  "timestamp": "2026-12-25T19:01:16.779Z",
  "environment": "production",
  "source": "server",
  "metadata": {
    "requestId": "req_123"
  },
  "tags": {
    "service": "billing",
    "region": "eu-west-1"
  },
  "contexts": {
    "runtime": {
      "name": "node",
      "version": "22"
    }
  },
  "url": "https://example.com/api/payments",
  "pathname": "/api/payments",
  "stack": null,
  "release": "2026.12.25",
  "serverName": "worker-01",
  "traceId": "trace_123",
  "spanId": "span_123"
}
```

Required fields:

- `level`
- `message`

Optional fields:

- `timestamp`
- `environment`
- `source`
- `metadata`
- `tags`
- `contexts`
- `url`
- `pathname`
- `stack`
- `release`
- `serverName`
- `traceId`
- `spanId`
- `transaction`
- `exception`

Preserve existing fields for backward compatibility. Unknown fields should be accepted initially rather than rejected, unless an explicit strict mode is introduced later.

### 3.2 Shared normalization

Move normalization and validation into versioned modules shared by the API implementation:

- Validate UTF-8-safe text and field sizes.
- Validate the level enum.
- Limit metadata, tags, and contexts to fixed serialized sizes.
- Normalize timestamps to UTC.
- Require an ISO-8601 timestamp when `timestamp` is supplied.
- Reject timestamps that parse as invalid dates.
- Reject timestamps more than 5 minutes in the future.
- Do not impose a fixed past-time limit.
- V2 rejects an omitted or invalid timestamp only when the field is supplied as malformed; a missing timestamp is assigned the server receive time.
- V1 keeps its current behaviour: invalid or omitted timestamps fall back to the server receive time.
- Fill environment from API-key environment.
- Fill source when omitted.
- Extract user agent and IP from trusted request headers.
- Apply server-side redaction.
- Preserve event IDs and idempotency keys.
- Generate a server `eventId` for every accepted event that omitted it before queueing.
- Reject malformed values consistently with typed error codes.

No SDK should need to know database or worker internals.

### 3.3 API versioning

Keep `/api/v1/logs` compatible and stable as the legacy contract.

- Introduce `/api/v2/logs` as the canonical universal contract for new SDKs and integrations.
- Use v2 for the expanded event schema and standardized batch/idempotency behavior described in this plan.
- Do not add v2-only fields to v1 in a way that breaks or unintentionally changes v1 behavior.
- Keep v1 response, validation, and payload behavior backward compatible.
- Optionally support v1 payload transformation into the v2 normalization pipeline.
- Publish `/api/v3/logs` only for future breaking contract changes.
- Version SDK payload envelopes internally or through a request header while targeting the v2 endpoint.
- Add `X-Logged-SDK` and `X-Logged-SDK-Version` headers.
- Include machine-readable response details for validation failures.

### 3.4 Delivery reliability

Add SDK and server delivery guarantees without claiming stronger guarantees than the system provides:

- SDK queueing and bounded buffering.
- Batching for background and server SDKs.
- Retry with exponential backoff and jitter for transient failures.
- Retry only status codes and network failures designated as transient.
- Idempotency keys for events and batches.
- Configurable flush interval and maximum batch size.
- Explicit `flush()` and `close()`/shutdown functions.
- Debug logs that never expose API keys.
- Platform-specific auto-capture enabled explicitly, never implicitly on servers.

Add a server-side delivery state:

- Use one queue item format with batch ID, project ID, user ID, API key audit ID, idempotency key, received time, log IDs, event IDs, and the accepted event payloads.
- Store one queue message per accepted batch subset.
- Generate missing event IDs before queueing and include them in the queue message.
- The batch queue message must include only accepted events; rejected events must never enter the queue.
- Add durable queue leasing and acknowledgment.
- Retry poisoned queue entries with dead-letter storage.
- Prevent duplicate database insertion by event ID/idempotency key.
- Track accepted, inserted, rejected, retried, and failed counts.

#### Queue durability design

The initial implementation will use PostgreSQL as the durable queueing source of truth.

- Add an ingestion batch table that stores one accepted batch with project, user, idempotency key, body hash, status, lease fields, retry count, queue timestamps, and the serialized accepted events.
- Insert the idempotency reservation and ingestion batch atomically in the API database transaction.
- Generate log IDs and event IDs before inserting the batch.
- The API returns a result only after the reservation and queue batch are persisted.
- The worker leases batches using database state and an expiry timestamp.
- Lease expiration makes a stalled batch available to another worker.
- Run database insertion for the entire accepted batch.
- Acknowledge the batch only after the database transaction succeeds.
- Retry transient database failures with bounded exponential backoff and jitter.
- Move entries to a dead-letter state after a documented retry count.
- Preserve event and error metadata for dead-letter inspection.
- Prevent duplicate database insertion with project-scoped event IDs.
- Count usage only for newly inserted events.
- Make queue operations observable through queued, leased, retried, acknowledged, duplicate, dead-lettered, and failed counters.

#### Worker deployment

Do not rely on a Next.js route or serverless function lifecycle as the sole log worker.

- Run a dedicated ingestion worker service or deploy it alongside a supported worker runtime.
- A scheduled worker may process leased batches on platforms that cannot host a persistent process.
- Worker startup must not depend on a public API route invocation.
- Add a worker liveness probe and backlog alerts.
- Define deployment behavior for overlapping workers and repeated leases.
- Redis is not a required dependency for the initial implementation.

### 3.5 Universal API and SDK boundary

The REST API is the source of truth. SDK implementations must not bypass, fork, or redefine it.

The universal API owns:

- Authentication.
- Payload validation.
- Environment resolution.
- Redaction.
- Normalization.
- Timestamp handling.
- Rate limits and entitlement checks.
- Batch acceptance.
- Idempotency behavior.
- Queueing and database insertion.
- Standard errors and HTTP responses.

An SDK owns only the language-specific client experience:

- Idiomatic configuration.
- Native logging and exception types.
- Framework and runtime integration.
- Local batching and bounded queueing.
- Automatic request or trace context when available.
- Retry scheduling and shutdown/flush hooks.
- Typed models and serialization.
- Package distribution and SDK-level documentation.

SDK changes must never be required to support a new language. A direct REST implementation must remain a supported, documented integration.

## 4. API Contract Work

### 4.0 Contract deliverables

Before implementation starts, produce:

- `openapi/logged-v2.yaml`, containing operations, headers, schemas, examples, and standard errors.
- JSON Schema files for a single event and the batch envelope.
- Shared conformance fixtures containing valid and invalid requests.
- A versioned changelog describing v1 compatibility and v2 additions.

OpenAPI and JSON Schema are authoritative references. README examples and SDK implementations must be generated or tested against them.

### 4.1 V2 request and response shapes

#### Single-event request

`POST /api/v2/logs`

```json
{
  "eventId": "evt_01J...",
  "level": "error",
  "message": "Database timeout",
  "timestamp": "2026-12-25T19:01:16.779Z",
  "environment": "production",
  "source": "server",
  "metadata": {
    "requestId": "req_123",
    "retryCount": 2
  },
  "tags": {
    "service": "billing"
  },
  "contexts": {
    "runtime": {
      "name": "node",
      "version": "22"
    }
  },
  "stack": "Error: Database timeout",
  "release": "2026.12.25",
  "traceId": "trace_123",
  "spanId": "span_123"
}
```

### 4.2 Validation

- Centralize validation for single and batch payloads.
- Return every rejected batch item with its original index and a stable error code.
- Add explicit limits and document all limits.
- Add optional `X-Request-ID` support and echo request IDs in responses.
- Reject oversized JSON based on decoded body bytes and reject invalid UTF-8.
- Expand source validation or add a known field rather than hardcoding only three source values.

#### Batch-event request

Use an `events` array:

```json
{
  "events": [
    {
      "eventId": "evt_01J...",
      "level": "info",
      "message": "Payment completed"
    },
    {
      "eventId": "evt_01K...",
      "level": "error",
      "message": "Payment failed"
    }
  ]
}
```

Rules:

- Maximum 100 events per batch.
- Maximum decoded request body: 256 KB.
- Return HTTP `202` when at least one event is accepted.
- Return HTTP `400` when every event is rejected.
- Partial success responses identify each rejected event by its zero-based index and stable error code.
- Never silently discard an invalid event from a batch.
- Validate the complete batch before queueing.
- Exclude rejected events before queueing and database insertion.
- Insert each accepted subset atomically.
- Do not require multiple independently accepted events to share one database transaction.
- If an accepted subset transaction fails, all events in that subset remain leased and are retried together.
- If a subset is partially committed despite an ambiguous database failure, event IDs and database unique constraints must prevent duplicate insertion.
- Insert accepted events with `ON CONFLICT (project_id, event_id) DO NOTHING`; a duplicate event must not fail the batch transaction or dead-letter otherwise valid events.
- After conflict handling, count only newly inserted events toward usage and accepted-event quota.
- Return an acceptance result only after all accepted events have been queued successfully.

#### Successful single-event response

```json
{
  "success": true,
  "id": "log_abc123",
  "eventId": "evt_01J...",
  "accepted": true,
  "duplicate": false,
  "requestId": "req_123"
}
```

#### Successful batch response

```json
{
  "success": true,
  "accepted": 1,
  "rejected": 1,
  "rejectedEvents": [
    {
      "index": 1,
      "error": {
        "code": "INVALID_LOG_LEVEL",
        "message": "The provided log level is invalid.",
        "requestId": "req_123"
      }
    }
  ],
  "events": [
    {
      "id": "log_abc123",
      "eventId": "evt_01J...",
      "accepted": true,
      "duplicate": false
    }
  ],
  "requestId": "req_123"
}
```

#### Standard error response

```json
{
  "success": false,
  "error": {
    "code": "INVALID_API_KEY",
    "message": "The provided API key is invalid.",
    "requestId": "req_123"
  }
}
```

The error payload must be identical across v2 single, batch, authentication, validation, and rate-limit operations. Entitlement limits remain distinct codes even when both entitlement and ordinary rate limits initially return HTTP `429`.

### 4.3 HTTP behavior

Standardize and test:

- `204` for `OPTIONS`.
- `202` for accepted asynchronous single-log and batch requests.
- `400` for invalid JSON or invalid payload.
- `409` for conflicting reuse of an idempotency key.
- `401` for missing or invalid API keys.
- `403` for archived projects.
- `413` for payloads larger than the configured limit.
- `429` for entitlement and rate limits.
- `5xx` only for actual server failures.

Update every README and documentation example that currently claims `201`.

Include standard rate-limit headers when applicable:

- `X-RateLimit-Limit`
- `X-RateLimit-Remaining`
- `X-RateLimit-Reset`
- `Retry-After`

Entitlement-limit responses must retain a dedicated code such as `PLAN_LIMIT_REACHED`, `PAYG_DISABLED`, or `PAYG_LIMIT_REACHED` rather than collapsing the reason into `RATE_LIMITED`.

### 4.4 Idempotency

Define event-level and request-level deduplication separately.

- Event-level deduplication uses an optional `eventId` supplied by SDKs and integrations.
- Request-level deduplication uses an optional `Idempotency-Key` request header.
- Event-level deduplication is scoped to the project, so key rotation or environment API-key rotation does not permit a repeated event to become a duplicate insertion.
- Request-level deduplication is scoped to the project and endpoint, so `Idempotency-Key` values remain isolated by project and cannot deduplicate `/api/v2/logs` against a future endpoint.
- API-key identity is recorded for auditing and authorization but is not part of event or request uniqueness.
- If a project rotates or replaces an API key, existing event IDs remain recognized and existing request keys remain reusable only within their documented retention window.
- Event IDs and idempotency keys must be stable, opaque strings with a documented length limit.
- Define separate database and ingestion-state uniqueness constraints.
- Deduplication must happen at the ingestion/queue boundary, not only through a PostgreSQL unique index.
- A duplicate request arriving before the original event is inserted must still return the existing event result.
- A worker or queue duplicate must not insert a second log.
- Define idempotency retention for at least 24 hours and document a configurable or longer production retention.
- Clean event ID and idempotency state explicitly rather than relying on normal log retention.
- Store the original response details needed to return a consistent result for repeat requests.
- A batch `Idempotency-Key` identifies the entire request; individual events still use their `eventId` when supplied.
- Reusing the same `Idempotency-Key` within one project and endpoint is allowed only when the request body hash matches. Return HTTP `409` with `IDEMPOTENCY_KEY_REUSED` when the body hash differs.
- Duplicate events do not increment accepted-event quota or usage counts.
- Duplicate requests return the original accepted/duplicate state as far as the retention record remains available.
- Generate and reserve the server log ID and event ID before queueing.
- Save the log ID, event ID, response status, and request body hash in the idempotency record.
- Reserve the idempotency record and insert the ingestion batch atomically in PostgreSQL.
- If reservation succeeds but queue appending fails, return a retryable server failure; do not report the event as a duplicate unless the same queue batch was actually recorded.

### 4.5 Payload limits

All SDKs and direct HTTP integrations must use identical documented limits:

| Limit | V2 value |
| --- | --- |
| Decoded request body | 256 KB |
| Events per batch | 100 |
| Message length | 10 KB UTF-8 |
| Stack trace length | 50 KB UTF-8 |
| Metadata serialized size | 50 KB UTF-8 |
| Tags serialized size | 16 KB UTF-8 |
| Contexts serialized size | 16 KB UTF-8 |
| Event ID length | 128 characters |
| Idempotency-Key length | 128 characters |
| Request timeout | SDK-configurable; 10 seconds is a baseline |

SDK batching must enforce both event count and decoded serialized byte size. An SDK must split a batch before sending rather than relying on the server to split it. A single event must be rejected locally or by v2 when it exceeds an individual field limit.

Define retryable outcomes explicitly:

- Retry transport failures and configured temporary network failures.
- Retry HTTP `408`, `425`, `429`, and `500/502/503/504` when the SDK is permitted to retry.
- Do not retry `400`, `401`, `403`, `413`, or permanent validation failures.
- Honor `Retry-After` for HTTP `429` and `503` when present.
- Keep failed SDK events in bounded local memory or storage until limits are reached.
- Define what happens when the ingestion service is unavailable: retain what the SDK runtime permits, then apply bounded drop policy and expose an observable error.

### 4.6 Database

Add migrations for:

- Require a database unique index on `(project_id, event_id)`; do not use a global event ID unique index.
- JSONB metadata/tags/contexts, only if migration cost and existing query patterns justify the conversion.
- `release`, `server_name`, `trace_id`, `span_id`, `transaction`, and exception fields.
- SDK/runtime fields for first-party language diagnostics.
- Indexes for project, timestamp, level, environment, trace ID, and release.

Avoid changing the public shape as a consequence of database changes.

## 5. JavaScript and TypeScript SDK

### 5.1 Fix existing behavior

- Add `baseUrl` with a safe default.
- Add environment variables or config for hosted and self-hosted deployments.
- Add `flush()`, `close()`, and transport retry support.
- Add `batchSize`, `flushInterval`, `timeout`, and retry configuration.
- Add event IDs and idempotency support.
- Make `capture()` and platform capture consistent for browser and server runtimes.
- Ensure browser auto-capture and console capture do not double-send one exception.
- Include SDK/runtime metadata automatically.
- Expose typed methods for `flush`, `close`, and availability state.

### 5.2 Compatibility and builds

- Preserve CJS, ESM, declarations, and browser-global builds.
- Add a no-DOM server entry point if browser-only dependencies leak into Node.js.
- Rebuild and publish `dist` artifacts through the package build.
- Add Node 18+ and supported browser matrix tests.
- Add a self-hosted transport test that verifies `baseUrl`.

## 6. REST-Based SDK Support

SDK support is optional wrapper coverage around the same REST API. Every SDK in this section must be implemented by calling `POST /api/v2/logs` and must not require a language-specific API implementation.

The REST API must be usable directly before the corresponding SDK exists. SDK launch status is a client convenience tier, not a backend capability tier.

### Recommended commercial rollout priority

| Priority | SDK | Reason |
| --- | --- | --- |
| 1 | JavaScript/TypeScript | Existing ecosystem and fastest migration path |
| 2 | Python | AI, backend, and data applications |
| 3 | Go | Infrastructure and backend services |
| 4 | PHP | Laravel and traditional web applications |
| 5 | Java/Kotlin | Enterprise ecosystem |
| 6 | C#/.NET | Enterprise ecosystem |
| 7 | Ruby | Rails ecosystem |
| 8 | Rust | Systems and performance applications |

This is a commercial priority, not a technical prerequisite. Build one SDK at a time after v2 and ingestion reliability are stable.

### Phase A: Python

Publish `logged` or `logged-sdk` with:

- Configurable `base_url`, API key, environment, timeout, and batching.
- Sync and async clients.
- `info`, `debug`, `warning`, `error`, `exception`, and `capture_exception`.
- Django, Flask, FastAPI, and generic WSGI/ASGI examples.
- Framework middleware for request context and exception capture.
- Exception classes that preserve `type`, `message`, and traceback.

Package targets: PyPI.

### Phase B: Go

Publish a Go module with:

- `Client`, `Logger`, and `Capture` APIs.
- Context support for request IDs and trace IDs.
- Standard `log/slog` integration.
- Gin, Echo, Fiber, and net/http examples.
- Stack traces and goroutine-safe batching.

Package targets: Go module proxy/GitHub.

### Phase C: Java and Kotlin

Publish Java and Kotlin-compatible libraries:

- Java `logged-java` client and SLF4J bridge.
- Kotlin coroutine support and Micronaut/Spring examples.
- Android support only after a separate mobile privacy and lifecycle design.

Package targets: Maven Central.

### Phase D: Ruby

Publish `logged-ruby` with:

- Rack middleware.
- Rails and Sidekiq examples.
- Exception and request context capture.
- Ruby logger integration.

Package targets: RubyGems.

### Phase E: PHP

Publish `logged-php` with:

- PSR-18 HTTP transport compatibility.
- PSR-3 logger adapter.
- Laravel and Symfony integrations.
- Composer package and PHP 8.1+ support.

Package targets: Packagist.

### Phase F: .NET and C#

Publish `Logged.NET` with:

- `ILogger` provider.
- ASP.NET Core middleware and hosting integration.
- Exception and distributed-tracing support.
- OpenTelemetry semantic compatibility.

Package targets: NuGet.

### Phase G: Rust

Publish `logged-rust` with:

- Sync and async transports behind feature flags.
- `tracing` subscriber/layer integration.
- Tokio and actix/axum examples.

Package targets: crates.io.

### Phase H: Mobile and edge runtimes

Design and publish SDKs only after first-class REST support exists:

- Swift and Apple ecosystem SDK.
- Kotlin Multiplatform and Android SDK.
- Dart and Flutter SDK.
- Cloudflare Workers, Deno, and Bun support.
- React Native support if browser/server transports are insufficient.

Package targets depend on the platform: Swift Package Manager, Maven/Gradle, pub.dev, and npm.

Mobile SDKs must not embed Logged server API keys. Until a dedicated native
credential feature exists, they use an app-provided sender to an authenticated
backend relay. Mobile buffering is bounded and memory-only; background flush
cannot promise delivery after OS suspension or process termination.

### SDK parity rule

Official SDKs do not need identical class names, but they must share:

- Constructor/config naming by language convention.
- The canonical payload.
- Environment and source behavior.
- Retry and batching defaults.
- Exception capture semantics.
- Redaction behavior.
- `flush`/`close` behavior.
- Trace, release, and server-name fields.
- Transport and API-key configuration.

## 7. Documentation

Expand the docs sidebar and examples with:

- Language overview.
- REST API quick start.
- Authentication.
- Event schema.
- Batching and idempotency.
- SDK installation and configuration.
- Framework examples.
- Self-hosting and custom base URL.
- Security and redaction.
- Limits and error responses.
- SDK compatibility matrix.
- Ingestion observability and queue health.
- SDK release automation and package verification.

Add dedicated pages or sections for Python, JavaScript/TypeScript, Go, Java/Kotlin, Ruby, PHP, C#/`.NET`, Rust, Swift/Kotlin Mobile, and Dart/Flutter.

Each example must include installation, initialization, sending a structured log, capturing an exception, environment configuration, correlation IDs and trace context where available, shutdown or flush behavior, and known limitations.

Keep cURL and HTTP examples canonical because they are usable from every language.

The SDK compatibility matrix must show implementation status for REST-only support, SDK support, framework integrations, and platform support.

## 8. Testing Strategy

### API contract tests

- Single valid and invalid payloads.
- Batch valid and rejected payloads.
- Exact size-limit boundaries.
- API-key environment normalization.
- API-key cache and project archival behavior.
- Rate and entitlement limits.
- CORS and preflight behavior.
- Timestamp normalization and future timestamp rejection.
- Redaction for nested metadata and strings.
- Idempotency and duplicate suppression.
- Conflicting idempotency key reuse and duplicate quota behavior.
- Ambiguous commit and generated-ID crash recovery.
- Queue enqueue and worker failure behavior.

### SDK conformance tests

Define a shared JSON fixture suite and run it against every official SDK:

- Required field validation.
- Optional field serialization.
- Metadata/tag/context serialization.
- Exception/stack serialization.
- Redaction.
- UTC timestamp formatting.
- Batch splitting.
- Retry behavior.
- Flush and close behavior.
- API-key omission and custom base URL.
- HTTP 202, 400, 401, 429, and network failure handling.

### Ingestion observability tests

- Verify accepted, rejected, duplicate, queued, leased, retried, acknowledged, dead-lettered, inserted, and failed counters.
- Verify queue delay and processing-lag metrics.
- Verify worker crash behavior during a lease.
- Verify dead-letter entries retain enough context for diagnostics without retaining secrets.
- Verify SDK retry and drop behavior is observable in debug or telemetry output.

### Package tests

Publish an example application or smoke test for every supported language before an SDK is marked supported:

- Send one event.
- Send a batch.
- Capture an exception.
- Flush on process shutdown.
- Integrate with the local/self-hosted base URL.

## 9. Security and Privacy

- Document API keys as project credentials.
- Never place API keys in browser source for server-only applications.
- Explain browser/public-key exposure and origin restrictions.
- For browser SDK and browser-script integrations, introduce a separate restricted ingestion credential rather than exposing the full project API key.
- Restricted browser ingestion credentials must be:
  - Scoped to the project and permitted environment.
  - Restricted to ingestion permissions only.
  - Bound to an allowlist of browser origins.
  - Subject to browser-specific rate limits and quota controls.
  - Revocable independently of server credentials.
  - Invalid for project management, billing, account, and other administrative operations.
- Keep server API keys private and usable only in trusted server environments.
- Browser credentials are public identifiers, not secrets. Security depends on origin restrictions, permission scope, rate limits, and revocation.
- Define CORS behavior using the credential's configured origin allowlist rather than a globally permissive wildcard.
- Handle `OPTIONS` preflight generically because it does not carry a Bearer credential.
- Return an allowlisted method and header set in preflight responses.
- Enforce the restricted credential's origin allowlist on the actual `POST`; reject the POST from an unregistered origin before queueing.
- Store the browser credential's project/environment/permission scope in authenticated server state.
- Do not expose server API keys through browser bundles, client environment variables, or public HTML configuration.
- Browser auto-capture must redact sensitive values and allow an opt-in request/body capture policy.
- Add dashboard controls for creating, rotating, restricting, and revoking browser ingestion credentials.
- Keep server-side redaction as mandatory defense in depth.
- Extend redaction with configurable key and pattern policies.
- Never automatically log cookies, authorization headers, or request bodies.
- Make request-body and sensitive-header capture opt-in.
- Add SDK privacy options for URLs and PII fields.
- Use HTTPS-only defaults for hosted and custom endpoints.
- Add dependency and package publishing security checks.

## 10. Implementation Sequence

Each phase is complete only after its implementation tasks and acceptance checks pass. Do not work on later SDK phases before the v2 contract and PostgreSQL queue are proven.

### Phase 0: Environment and migration safety

- [x] Create a dedicated Git branch for v2.
- [x] Create a Neon development or preview branch from the desired parent database.
- [x] Configure a separate `DATABASE_URL` for local, preview, and production environments.
- [x] Confirm migrations are stored and committed under `drizzle/`.
- [x] Test migrations only on the Neon development/preview branch.
- [x] Add a documented migration and rollback procedure.
- [x] Add a production snapshot/backup step before applying destructive migrations.
- [x] Verify `/api/v1/logs` remains unaffected by migration changes.

**Acceptance criteria**

- [x] Local and preview environments use the v2 schema safely.
- [x] Production is unchanged until the migration is explicitly approved.
- [x] Migration files are reproducible from Git.

### Phase 1: Fix v1 worker reliability

- [x] Patch the current v1 queue or worker before starting v2 queue work.
- [x] Prevent queue entries from being removed before database insertion succeeds.
- [x] Ensure v1 batch insertion and usage counting behave consistently.
- [x] Add v1 worker crash and retry tests.
- [x] Add queue backlog and worker failure logging.

**Acceptance criteria**

- [x] A worker crash does not lose a leased v1 batch.
- [x] v1 duplicate delivery is safe.
- [x] v1 behavior remains backward compatible.

### Phase 2: Define the v2 contract

- [x] Introduce `/api/v2/logs` beside `/api/v1/logs`.
- [x] Publish `openapi/logged-v2.yaml`.
- [x] Publish JSON Schema for single-event and batch requests.
- [x] Publish JSON Schema for success and error responses.
- [x] Define the single-event and batch envelope.
- [x] Define all v2 status codes and standard error payloads.
- [x] Define 256 KB request, 100-event, field, and UTF-8 size limits.
- [x] Define SDK and request headers.
- [x] Define v1 and v2 timestamp compatibility behavior.
- [x] Define project-scoped event and request idempotency.
- [x] Define `409` behavior for mismatched idempotency request bodies.
- [x] Define 202, 400, 401, 403, 413, 429, and 5xx behavior.
- [x] Publish shared valid and invalid conformance fixtures.

**Acceptance criteria**

- [x] OpenAPI and JSON Schema validate all supported v2 examples.
- [ ] cURL and HTTP integrations can use v2 without an SDK.
- [ ] Existing v1 integrations remain unchanged.
- [x] Partial batch rejection is documented and testable.
- [x] Response and error formats are consistent.

### Phase 3: PostgreSQL durable ingestion

- [x] Add an ingestion batch migration.
- [x] Add an idempotency reservation migration.
- [x] Add project-scoped `(project_id, event_id)` uniqueness.
- [x] Generate log IDs and event IDs before queue insertion.
- [x] Atomically reserve idempotency and insert the ingestion batch.
- [x] Store lease owner, lease expiry, retry count, status, body hash, and timestamps.
- [x] Store serialized accepted event payloads in the ingestion batch.
- [x] Implement batch lease acquisition.
- [x] Implement acknowledgment after database insertion succeeds.
- [x] Implement lease expiry and retry.
- [x] Implement dead-letter state and bounded retry count.
- [x] Implement dead-letter replay tooling.
- [x] Insert events with `ON CONFLICT (project_id, event_id) DO NOTHING`.
- [x] Count usage only for newly inserted events.
- [ ] Deploy and run a dedicated worker outside Next.js route lifecycles.
- [ ] Add worker health, liveness, backlog, retry, and dead-letter metrics.
- [ ] Test duplicate queue delivery.
- [ ] Test worker crash during a lease.
- [ ] Test ambiguous database commit.
- [ ] Test API-key rotation.

**Acceptance criteria**

- [ ] Worker crashes do not lose accepted batches.
- [ ] Lease expiry makes stalled batches retryable.
- [ ] Acknowledgment occurs only after database success.
- [ ] Duplicate event IDs do not fail or dead-letter a valid batch.
- [ ] Rejected events never enter the ingestion table.
- [ ] Duplicates do not increase usage.
- [ ] Queue lag and failure states are observable.

**V2 release gate**

- [ ] Do not publicly promote v2 until Phase 2 and Phase 3 pass all acceptance checks.

### Phase 4: JavaScript and TypeScript SDK

- [x] Add `baseUrl` support with the hosted endpoint as the default.
- [x] Add retry, batch, timeout, flush interval, and byte-count configuration.
- [x] Add `flush()` and `close()` lifecycle methods.
- [x] Add event ID and idempotency support.
- [x] Batch by both event count and serialized byte size.
- [x] Add SDK metadata and UTC timestamps.
- [x] Keep browser and server capture behavior separate.
- [ ] Preserve CJS, ESM, declarations, and browser-global builds.
- [ ] Rebuild and publish `dist` artifacts.
- [x] Run SDK conformance fixtures against v2.
- [ ] Run hosted and self-hosted smoke tests.
- [x] Keep v1 SDK compatibility intact.

**Acceptance criteria**

- [ ] JavaScript/TypeScript works against hosted and local v2 instances.
- [x] Retries, batching, byte limits, flush, close, and custom URLs pass tests.
- [x] Existing v1 integrations remain compatible.

### Phase 5: Browser ingestion credentials

- [x] Add restricted browser credential database tables or fields.
- [x] Scope credentials to project and environment.
- [x] Restrict credentials to ingestion permissions.
- [x] Add origin allowlists.
- [x] Add browser-specific quota and rate limits.
- [x] Make credentials independently revocable.
- [x] Add dashboard create, rotate, restrict, and revoke controls.
- [x] Handle `OPTIONS` preflight generically.
- [x] Enforce origin restrictions on the actual `POST`.
- [x] Update browser SDK and script-tag usage to use restricted credentials.
- [x] Never expose server API keys in browser examples or bundles.
- [x] Keep browser auto-capture redaction and opt-in request capture.

**Acceptance criteria**

- [x] Browser credentials cannot access administrative APIs.
- [x] Unregistered origins are rejected.
- [x] Browser preflight succeeds without a Bearer credential.
- [x] Server API keys are never required or exposed by browser applications.

### Phase 6: Python SDK

- [x] Implement a Python v2 client.
- [x] Support synchronous and asynchronous APIs.
- [x] Support batching, retries, flush, close, and custom base URLs.
- [x] Support exception and traceback capture.
- [x] Add Django, Flask, and FastAPI examples.
- [x] Run shared conformance fixtures.
- [x] Add Python SDK package documentation.
- [ ] Publish package to PyPI.

**Acceptance criteria**

- [x] Python passes the shared v2 fixture suite.
- [x] Python exception capture and framework example syntax pass smoke tests.
- [ ] Django, Flask, and FastAPI integrations pass runtime smoke tests.
- [x] Python supports hosted and self-hosted base URLs.

### Phase 7: Additional SDKs

- [x] Add Go SDK after v2, JavaScript, browser credentials, and Python are stable (`go test ./...`, `go test -race ./...`, `go vet ./...`, and `gofmt` pass).
- [x] Add PHP SDK source and tests (native runtime verification pending).
- [x] Add Java/Kotlin SDK source and tests (Gradle/JVM verification pending).
- [x] Add C#/.NET SDK source and tests (native build/run verification pending).
- [x] Add Ruby SDK source and tests (native runtime verification pending).
- [x] Add community SDK governance and conformance documentation.
- [x] Add SDK compatibility matrix with current verification gaps.
- [ ] Add SDK release automation and package provenance (Go tag workflow authored; other packages and execution verification remain pending).

**Acceptance criteria**

- [ ] Every official SDK passes shared fixtures (PHP, Java/Kotlin, .NET, and Ruby suites are authored but have not yet been run; Go, Python, and JavaScript suites have passed).
- [ ] Framework integrations match native ecosystem conventions.
- [ ] Package releases are reproducible (Go tag workflow is authored but has not yet run).

### Phase 8: Mobile and edge

- [x] Add Swift source package, app-provided relay sender, and lifecycle/conformance tests (native Swift execution pending).
- [x] Add Dart/Flutter source package, app-provided relay sender, and lifecycle/conformance tests (native Dart execution pending).
- [x] Evaluate React Native credential and runtime fit; direct mobile credential use is not supported.
- [x] Evaluate Deno, Bun, and Cloudflare Workers at source level and add examples (runtime smoke tests pending).
- [x] Document mobile privacy, lifecycle, shutdown, relay, and memory-only buffering behavior.

**Acceptance criteria**

- [ ] Mobile SDK lifecycle behavior is tested (test suites are authored but native execution is pending).
- [ ] Edge SDK behavior follows the same v2 contract (examples are authored; runtime smoke tests are pending).
- [x] SDK availability is not required for direct REST support.

## 11. Acceptance Criteria

“All languages” is complete for the first release when:

- [ ] Every language can submit a valid event using cURL/HTTP without an SDK.
- [ ] The canonical universal `POST /api/v2/logs` API requires no language-specific routes.
- [ ] The existing `POST /api/v1/logs` API remains backward compatible.
- [ ] SDKs are documented as optional wrappers and are not required for REST compatibility.
- [ ] Event and request idempotency scopes are project-specific and independent of API-key identity.
- [ ] Batch accepted subsets are atomic and rejected events never enter the queue.
- [ ] Browser ingestion uses restricted credentials with origin and permission controls.
- [ ] The REST contract is schema-defined and covers all documented fields.
- [ ] SDK support status is published for each language tier.
- [ ] JavaScript/TypeScript remains backward compatible.
- [ ] JavaScript/TypeScript and Python have official SDKs in the first release.
- [ ] Additional official SDKs are driven by user demand after v2, reliability, browser credentials, and the first two SDKs are stable.
- [ ] Mobile SDK decisions are documented and supported by privacy/lifecycle requirements.
- [ ] Every SDK supports custom base URLs and hosted defaults.
- [ ] Every SDK passes shared conformance fixtures.
- [ ] Retry, batching, flush, exception capture, redaction, and trace context behave consistently.
- [ ] Documentation contains no incorrect 201 or fixed-host-only claims.
- [ ] API, ingestion, queue, and SDK changes have automated tests.
- [ ] Package releases are reproducible and published through language-native registries.
