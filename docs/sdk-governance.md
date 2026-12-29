# Official SDK governance

This page defines the minimum bar for packages maintained as official Logged
SDKs. Language packages are optional clients for the canonical
`POST /api/v2/logs` contract; REST compatibility does not depend on them.

## Contract and parity requirements

Every official SDK must:

- Use the v2 event and batch envelope without changing server semantics.
- Support the hosted default and configurable self-hosted base URLs.
- Enforce the documented request/event limits before sending where practical.
- Use a bounded queue and make retryable delivery failures visible.
- Retry only network failures and the documented retryable HTTP statuses, with
  exponential backoff and jitter; preserve the idempotency key and bytes across
  attempts for one batch.
- Expose explicit flush and shutdown behavior that does not silently discard
  buffered events.
- Redact common secret-like values before sending and capture exceptions using
  language-native error/traceback conventions.
- Avoid sending credentials in URLs, following cross-origin redirects with
  credentials, or logging API-key values.
- Include tests for valid/invalid conformance fixtures, batch splitting,
  redaction, retries, error handling, flush, and close.
- Mobile SDKs must never require a Logged server project key in an app binary.
  Until a dedicated native credential flow exists, mobile SDKs use an
  app-provided sender to an authenticated backend relay. Mobile queues must
  document process-loss behavior and must not imply durable/background delivery.

Use native API names and lifecycle patterns for each language. Behavioral
parity matters; identical method names and implementation internals do not.
Framework adapters should be small examples or optional integrations, not
mandatory runtime dependencies of a core SDK.

## Changes and contribution process

For changes to an official SDK:

1. Identify the shared contract behavior or language-specific defect being
   changed.
2. Add or update a shared fixture when the wire contract itself changes.
3. Add focused package tests for behavior that a fixture cannot express, such
   as retries, queue bounds, concurrency, and shutdown.
4. Run that package's formatting, static checks, unit tests, and local HTTP
   smoke tests on its declared minimum and current Go/toolchain runtimes.
5. Update the package guide and compatibility matrix, including known runtime
   or framework verification gaps.
6. Release only from a reviewed version tag through the language's native
   release process. Never commit API keys, credentials, or registry tokens.

Contract changes remain server-first: the API/schema and shared fixtures define
the behavior, then SDKs adopt it. An SDK must not silently introduce a
language-only wire format.

## Versioning and support states

- **Preview**: public source is available, but one or more release gates remain
  incomplete.
- **Supported**: published package, passing conformance and smoke tests, and
  documented support/runtime range.
- **REST only**: use the API directly; no official SDK is promised.

Compatibility status must not be upgraded solely because code or tests have
been added. Record what was actually executed in the compatibility matrix.

## Release integrity

Release automation must test the exact tag, create a deterministic source or
package artifact, attach build provenance where the registry/platform supports
it, and publish with least-privilege credentials. Go modules are resolved from
version tags by the Go module proxy; their source checksums are recorded by
the Go checksum database (`sum.golang.org`). The Go release workflow additionally attests the tagged source
archive. Registry publishing remains a separate explicit release action.
