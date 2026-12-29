# Logged v2 Ingestion API

Status: Preview implementation. Do not publicly promote v2 until the durable worker and conformance release gates pass.

## Purpose

`POST /api/v2/logs` is the canonical, language-neutral ingestion contract for Logged.

All integrations should send the same JSON event shape. Native SDKs are optional ergonomic wrappers around v2; they do not add language-specific backend APIs.

The v1 endpoint remains available for backward compatibility:

- `POST /api/v1/logs`: existing contract and behavior.
- `POST /api/v2/logs`: canonical preview contract for new REST integrations.

The normative API description is [openapi/logged-v2.yaml](openapi/logged-v2.yaml).
Request and response JSON Schemas are in [schemas/v2/](schemas/v2/).

## Authentication

Send the project API key as a Bearer credential:

```http
Authorization: Bearer YOUR_PROJECT_API_KEY
Content-Type: application/json
```

Server integrations must keep API keys private.
V2 rejects non-browser credentials when an `Origin` header is present. Browser
requests must use the restricted `lgbr_` credential; v1 compatibility is
unchanged.

Requests may include `Idempotency-Key` (1–128 UTF-8 bytes), `X-Logged-SDK`, and
`X-Logged-SDK-Version`. SDK headers are optional attribution metadata. The
server returns a generated request identifier in both the JSON body and
`X-Request-ID`.

Browser integrations must use a separate restricted credential created in the
project dashboard. Its `lgbr_` value is public by design and is not a server
project API key:

- It is scoped to one project and one environment.
- It is valid only for v2 log ingestion, not project, billing, account, or
  administrative APIs.
- It is restricted to 1-25 exact HTTP(S) origins and can be revoked or rotated
  independently.
- Its database-backed defaults are 60 requests per minute and 10,000 newly
  accepted events per rolling 24-hour window. Dashboard limits can be raised to
  at most 600 requests per minute and 1,000,000 events per 24 hours.
- The raw value is shown only when created or rotated; only its hash is stored.

The server validates `Origin` on every actual browser-credential `POST` before
queueing. `OPTIONS` preflight is generic because it does not carry a Bearer
credential. Never put a server project API key in browser code.

## Base URL

Hosted:

```text
https://logged.oheo.site/api/v2/logs
```

Self-hosted or local:

```text
http://localhost:3000/api/v2/logs
```

SDKs must expose a configurable `baseUrl`.

## Single-Event Request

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
  "url": "https://example.com/api/payments",
  "pathname": "/api/payments",
  "stack": "Error: Database timeout",
  "release": "2026.12.25",
  "serverName": "worker-01",
  "traceId": "trace_123",
  "spanId": "span_123"
}
```

### Required fields

| Field | Type | Description |
| --- | --- | --- |
| `level` | string | `log`, `debug`, `info`, `success`, `warn`, or `error`. |
| `message` | string | Human-readable event message. |

### Optional fields

| Field | Type | Description |
| --- | --- | --- |
| `eventId` | string | Stable project-scoped event identifier. |
| `timestamp` | string | ISO-8601 event timestamp. |
| `environment` | string | `development`, `staging`, or `production`. |
| `source` | string | Event origin: `server`, `client`, `edge`, or another documented source. |
| `metadata` | object | Application-specific structured context. |
| `tags` | object | Low-cardinality identifiers such as service or region. |
| `contexts` | object | Runtime, device, framework, or application context. |
| `url` | string | Full request or event URL. |
| `pathname` | string | URL pathname. |
| `stack` | string | Exception stack trace. |
| `release` | string | Application or deployment release. |
| `serverName` | string | Host or worker name. |
| `traceId` | string | Distributed trace identifier. |
| `spanId` | string | Distributed span identifier. |
| `transaction` | string | Transaction or operation name. |
| `exception` | object | Structured exception data. |

Unknown fields should be accepted until a future strict contract is explicitly introduced.
At the top level, `events` is reserved for the batch envelope.

## Batch Request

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

- Maximum 100 events per request.
- Maximum request body: 262,144 bytes after transfer decoding, before JSON parsing.
- SDKs must split batches by event count and serialized byte size.
- Validate each event independently. Valid events are still accepted when other
  events are invalid; invalid entries are returned with their original index.
- Invalid events never enter the durable ingestion queue.
- Newly accepted events in one request are queued together in one durable batch.
- `accepted` counts valid events, including duplicates; `queued` counts only new
  events enqueued for processing.
- A duplicate event must not fail the accepted subset or dead-letter otherwise
  valid events.
- Duplicate events do not count toward usage or accepted-event quota.
- If all events are invalid, return 400 with `rejectedEvents`.

## Successful Responses

### Single event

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

### Batch

```json
{
  "success": true,
  "accepted": 1,
  "queued": 1,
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
      "index": 0,
      "id": "log_abc123",
      "eventId": "evt_01J...",
      "accepted": true,
      "duplicate": false
    }
  ],
  "requestId": "req_123"
}
```

If at least one event is accepted, v2 returns `202`.
If every event is rejected, v2 returns `400`.
Single-event success returns `id`, `eventId`, `accepted`, and `duplicate` at the
top level. Batch success includes one indexed result for each valid event and
separate indexed `rejectedEvents`.

## Error Response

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

## HTTP Status Codes

| Status | Meaning |
| --- | --- |
| `204` | CORS preflight succeeded. |
| `202` | At least one event was accepted asynchronously. |
| `400` | Invalid JSON or every event was rejected. |
| `409` | Idempotency key was reused with a different body hash. |
| `401` | API key is missing or invalid. |
| `403` | Project or credential is archived or prohibited. |
| `413` | Request body exceeds 256 KB. |
| `429` | Rate limit or entitlement limit reached. |
| `500` | Unexpected server failure. |
| `503` | Durable ingestion or database temporarily unavailable; retry with the same idempotency key. |

Entitlement and quota limits use dedicated codes such as:

- `PLAN_LIMIT_REACHED`
- `PAYG_DISABLED`
- `PAYG_LIMIT_REACHED`

Ordinary rate limiting uses `RATE_LIMITED`.

## Rate-Limit Headers

```http
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 42
X-RateLimit-Reset: 179...
Retry-After: 30
```

SDKs should honor `Retry-After` for `429` and `503`.

## Payload Limits

| Limit | V2 value |
| --- | --- |
| Decoded request body | 256 KB |
| Events per batch | 100 |
| Message | 10,240 UTF-8 bytes |
| Stack trace | 51,200 UTF-8 bytes |
| Metadata | 51,200 serialized UTF-8 bytes |
| Tags | 16,384 serialized UTF-8 bytes |
| Contexts | 16,384 serialized UTF-8 bytes |
| Exception object | 51,200 serialized UTF-8 bytes |
| URL / pathname | 2,048 UTF-8 bytes each |
| Source | 64 UTF-8 bytes |
| Release, serverName, traceId, spanId, transaction | 256 UTF-8 bytes each |
| `eventId` | 128 UTF-8 bytes |
| `Idempotency-Key` | 128 UTF-8 bytes |
| SDK request timeout | Configurable; 10 seconds baseline |

## Timestamps

V2 rules:

- `timestamp` must be ISO-8601 with a timezone when supplied.
- Invalid timestamp values are rejected.
- Timestamps more than 5 minutes in the future are rejected.
- There is no fixed past-time limit.
- A missing timestamp is assigned the server receive time.
- Stored timestamps are normalized to UTC.

V1 keeps its existing timestamp fallback behavior.

## Idempotency

V2 separates event-level and request-level deduplication.

### Event ID

- Optional request field: `eventId`.
- Unique within a project.
- API-key rotation does not allow an event to be inserted twice.
- The server generates a server `eventId` before queueing when omitted.
- Use project-scoped `(project_id, event_id)` uniqueness.
- Database insertion uses `ON CONFLICT (project_id, event_id) DO NOTHING`.

### Request Idempotency Key

```http
Idempotency-Key: evt_request_01J...
```

- Optional request header.
- Scoped to project and endpoint.
- The server stores a SHA-256 hash of the exact request-body bytes.
- Repeating the same key and exact body returns the original 202 result for at
  least 24 hours.
- Reusing the key with a different body hash within the same project and endpoint returns `409` with `IDEMPOTENCY_KEY_REUSED`.
- API-key identity is audit data, not idempotency uniqueness.
- Idempotency records are retained for at least 24 hours.

### Crash Safety

The server must generate and reserve:

- The log ID.
- The event ID.
- The idempotency response state.
- The request body hash.

ID reservation and ingestion-batch insertion must be atomic in PostgreSQL.
If reservation succeeds but queue insertion fails, v2 must return a retryable server failure; it must not falsely return duplicate unless the same batch was already recorded.

## Durable Ingestion

The initial implementation uses PostgreSQL as the durable ingestion queue source of truth.

For each accepted batch, the database stores:

- Batch ID.
- Project and user IDs.
- API-key audit ID.
- Idempotency key and body hash.
- Generated log IDs and event IDs.
- Accepted event payloads.
- Lease owner and lease expiry.
- Retry count and status.
- Queue, receive, acknowledgment, and dead-letter timestamps.
- Lease owner and lease token.
- Idempotency response for exact request replay.
- Project-scoped event reservations so duplicates are excluded before quota
  accounting as well as protected by the log table unique index.

Worker behavior (`npm run worker:v2`):

1. Lease an accepted batch.
2. Insert the complete accepted subset transactionally.
3. Use project-scoped event conflict handling.
4. Update usage for newly inserted events only.
5. Acknowledge only after database insertion succeeds.
6. Retry transient failures with backoff and jitter.
7. Dead-letter poison batches after the configured retry limit.
8. Support dead-letter replay after the underlying failure is resolved.

Dead-letter replay is available through
`npm run replay:v2-dead-letter -- <batch-id>`. Worker heartbeat and queue metrics
are recorded in PostgreSQL and emitted to the worker log every 30 seconds.

The worker must run separately from Next.js route lifecycles. A scheduled or dedicated worker is acceptable for deployment platforms that cannot provide a persistent process.

Redis is not a required v2 dependency. Redis scaling is documented separately in [redis_scaling_plan.md](redis_scaling_plan.md).

## SDK Retry Behavior

SDKs may retry:

- Network failures.
- HTTP `408`, `425`, `429`, `500`, `502`, `503`, and `504`.

SDKs must not retry:

- HTTP `400`.
- HTTP `401`.
- HTTP `403`.
- HTTP `413`.
- Permanent local validation failures.

SDK retries must use exponential backoff and jitter.
SDK queues must be bounded and must expose what happens to dropped events.

## CORS

- `OPTIONS` returns `204` and a generic allow-method/header set without
  authenticating a credential.
- For a browser credential, `POST` requires an `Origin` that exactly matches
  one of the credential's configured origins. A missing or unregistered origin
  is rejected before queueing.
- Successful and error responses for an allowed browser origin return that
  exact origin in `Access-Control-Allow-Origin` and include `Vary: Origin`.
- Server project keys retain the existing server-ingestion behavior.

## v1 Compatibility

v1 remains backward compatible:

- Existing `/api/v1/logs` requests continue to work.
- Existing v1 payload fields continue to be accepted.
- v1 response behavior is not changed into the v2 response contract.
- v1 invalid timestamps keep the existing fallback behavior.
- v1 is normalized into the shared ingestion pipeline only where that can be done without breaking existing integrations.

### REST examples

Single event:

```bash
curl -i https://logged.oheo.site/api/v2/logs \
  -H "Authorization: Bearer YOUR_PROJECT_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: checkout-attempt-01" \
  -d '{
    "eventId": "evt_checkout_01",
    "level": "error",
    "message": "Payment provider timed out",
    "environment": "production",
    "source": "server",
    "metadata": { "requestId": "req_123" },
    "tags": { "service": "checkout" }
  }'
```

Batch requests use the same event shape inside `events`. A batch can return
202 with both accepted and rejected event entries, making REST integration
possible without an SDK.

## v2 Release Checklist

Before public v2 release:

- [x] Patch the v1 queue reliability issue.
- [x] Publish and validate the v2 OpenAPI specification.
- [x] Publish and validate v2 JSON Schemas.
- [ ] Apply PostgreSQL migrations to preview and staging.
- [ ] Test worker crash, lease expiry, retry, duplicate, and dead-letter behavior.
- [ ] Update the JavaScript/TypeScript SDK.
- [ ] Add and test browser credentials.
- [ ] Add Python SDK support.
- [ ] Run shared SDK and REST conformance fixtures.
- [ ] Verify v1 and v2 can run concurrently.

## Implementation Reference

The full phased implementation checklist is in [implementation_plan_for_all_languages.md](implementation_plan_for_all_languages.md).
