# Mobile and edge SDK platform evaluation

This evaluation describes the existing v2 API and SDK source behavior. It is
not a claim that the listed runtimes have been certified by native integration
tests.

## Mobile credential boundary

Never put a Logged server project key in an iOS, Android, Flutter, or React
Native binary. A shipped credential can be extracted from the app. The existing
`lgbr_` credential is specifically for browser ingestion: the v2 endpoint
requires an allowed HTTP `Origin` header, and the credential is not a native
application identity mechanism.

The Swift and Dart clients in this repository therefore build and buffer v2
events, but require a host-provided sender. The host app must submit batches to
its own authenticated backend relay; that relay adds the Logged server key and
forwards the unchanged batch to `POST /api/v2/logs`. The relay should authenticate
the app's user/session, rate-limit, validate size, avoid returning the Logged
secret, and preserve the batch idempotency key. A dedicated native credential
flow is a separate API/security project and is not included here.

## Mobile privacy and lifecycle

- No automatic capture of device identifiers, location, screens, user data,
  cookies, or request bodies.
- Secret-like keys and token assignments are redacted before serialization;
  callers remain responsible for minimizing personal and sensitive data.
- Queues are bounded and memory-only. They are not durable and are discarded
  when the process exits.
- There is no timer-based delivery or promise that background work will finish.
  Apps explicitly call `flush()` at useful lifecycle boundaries and handle
  failure; platform suspension and termination may interrupt delivery.
- A batch's serialized bytes and idempotency key remain stable during retries.
  Do not treat retries as guaranteed delivery if the app or OS terminates.
- Close/flush before orderly shutdown where possible; avoid blocking the UI
  thread and do not wait indefinitely during a background transition.

## Platform status and recommendations

| Platform | Assessment | Recommended use |
| --- | --- | --- |
| Swift / Apple | Source package uses Foundation, async APIs, and an injected sender. Native compile and lifecycle tests are pending. | Use an authenticated app backend relay; explicitly flush while foregrounded or during a bounded background task. |
| Dart / Flutter | Pure Dart package uses an injected async sender and no plugin dependencies. Native compile and lifecycle tests are pending. | Supply the sender from the app's auth/network stack; flush on lifecycle changes without relying on process persistence. |
| React Native | The existing JavaScript SDK uses Web APIs, but its v2 browser guard detects `window`. A server key is rejected in browser-like contexts; `lgbr_` credentials require a verified `Origin`, which is not a native-app auth boundary. | Do not use the browser credential or embed a server key. Route through an authenticated backend relay. A React Native-specific adapter remains unevaluated at runtime. |
| Deno | Existing JS transport source uses `fetch`, `URL`, `TextEncoder`, `crypto.getRandomValues`, `AbortController`, and timers; these are Web APIs. No Deno-specific SDK is needed at source level. | A server-side Deno process can use a server key from environment permissions and explicitly flush/close. Test package resolution and runtime behavior before claiming support. |
| Bun | The same Web API-based JS transport is a plausible fit; the package also ships ESM/CJS entry points. No Bun-specific SDK is needed at source level. | Use the server key from environment configuration and explicitly flush/close. Bun-specific package/runtime smoke tests remain pending. |
| Cloudflare Workers | Web APIs and environment bindings fit the transport model; Workers are request-scoped and should not rely on timers or a resident queue. | Keep the key in a Worker secret. Use `ctx.waitUntil(logger.close())` for best-effort flush, or await delivery when the response can wait. Use a durable queue only when the application requires persistence. |

These are source-based assessments, not runtime certifications. Edge runtime
support must be smoke-tested against each runtime's module resolver and
deployment configuration before the compatibility matrix is promoted.

## Edge usage pattern

For Deno and Bun, create a v2 `Logged` instance per request or bounded task,
keep the project key in server-side environment configuration, and await
`close()` before finishing. For Cloudflare Workers, use an environment secret
and attach close/flush to the request execution context's `waitUntil`. Avoid
assuming a partial batch timer will run after the request lifecycle ends.

Example entry points are in
[`packages/sdk/examples/edge`](../packages/sdk/examples/edge/). Smoke-test them
with a non-production project and the runtime's secret/environment mechanism;
do not commit keys. For example, Deno needs explicit `--allow-env` and
`--allow-net` permissions. Cloudflare deployments should set
`LOGGED_API_KEY` with `wrangler secret put`, not in a checked-in vars file.

Direct HTTP/REST remains available in every runtime; the SDK is optional.
