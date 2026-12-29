# @oheoco/logged

> Simple, lightweight application logging and error monitoring SDK for JavaScript, TypeScript, React, and Next.js applications.

## Installation

```bash
npm install @oheoco/logged
```

or with yarn / pnpm / bun:

```bash
yarn add @oheoco/logged
pnpm add @oheoco/logged
bun add @oheoco/logged
```

---

## Quickstart

The SDK defaults to the existing v1 endpoint for compatibility:

```bash
https://logged.oheo.site/api/v1/logs
```

Set `apiVersion: "v2"` to use the v2 preview endpoint. `baseUrl` is the host
or path prefix; the SDK appends `/api/v{version}/logs`.

### Initialize the SDK

This example uses a server project key and belongs in a trusted server
environment.

```typescript
import { Logged } from "@oheoco/logged";

const logger = new Logged({
  apiKey: "YOUR_SERVER_API_KEY",
  environment: "production",
});
```

### V2 preview

```typescript
const logger = new Logged({
  apiKey: process.env.LOGGED_API_KEY!,
  apiVersion: "v2",
  baseUrl: "http://localhost:3000",
  environment: "production",
});

logger.logEvent({
  level: "error",
  message: "Payment provider timed out",
  eventId: "payment-timeout-123",
});
```

The v2 transport generates an event ID and UTC timestamp when omitted, adds
SDK headers, and reuses a request idempotency key across retries.

For browser applications, create a restricted browser ingestion credential in
the project dashboard and use that `lgbr_` key instead of a server project API
key. The SDK selects v2 automatically for browser credentials; you can also set
`apiVersion: "v2"` explicitly. Browser credentials are public identifiers, so
limit them to exact origins and the environment they serve.

```typescript
const logger = new Logged({
  apiKey: process.env.NEXT_PUBLIC_LOGGED_BROWSER_KEY!,
  apiVersion: "v2",
  environment: "production",
});
```

---

## Usage

### 1. Manual Logging

Log messages across standard log levels (`log`, `info`, `success`, `warn`, `error`, `debug`):

```typescript
// Basic log messages
logger.info("User completed onboarding process");
logger.success("Payment verified successfully", { amount: 49.99, currency: "USD" });
logger.warn("Rate limit approaching", { remaining: 5 });
logger.error("Failed to connect to database", { dbHost: "db.example.com" });

// Tabular data
logger.table("Users", [
  { name: "Alice", active: true, revenue: 1200 },
  { name: "Bob", active: false, revenue: 980 },
]);
```

### 2. Manual Error Capture

Capture caught exceptions or custom error objects with stack trace formatting:

```typescript
try {
  throw new Error("Payment processing failed");
} catch (err) {
  logger.capture(err, { userId: "usr_123" });
}
```

### 3. Automatic Browser Error Capture

Automatically catch unhandled promise rejections and global browser uncaught errors:

```typescript
// Enable auto capture for window.onerror and unhandledrejection
logger.auto();

// To stop auto capture later:
// logger.stopAutoCapture();
```

### 4. Console Interception

Interceptors for standard `console.log`, `console.warn`, `console.error`, and `console.info` calls:

```typescript
// Intercept all native console calls and route them to Logged
logger.interceptConsole();

// To stop console interception later:
// logger.stopConsoleInterception();
```

---

## Configuration Options

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `apiKey` | `string` | **Required** | Server project API key or restricted browser ingestion credential. |
| `apiVersion` | `"v1" \| "v2"` | `"v1"` | Selects the API contract. v2 is currently preview. |
| `baseUrl` | `string` | `"https://logged.oheo.site"` | API host or path prefix; the SDK appends the versioned logs path. |
| `environment` | `string` | `undefined` | Adds an environment label. V2 accepts `development`, `staging`, or `production`. |
| `debug` | `boolean` | `false` | Enables additional internal capture diagnostics. |
| `maxBatchSize` | `number` | `100` | Maximum events per request (1–100). |
| `maxBatchBytes` | `number` | `262144` | Maximum serialized UTF-8 request size (1–262144 bytes). |
| `flushIntervalMs` | `number` | `100` | Delay before sending a non-full batch. |
| `timeoutMs` | `number` | `10000` | Timeout for each HTTP attempt. |
| `maxRetries` | `number` | `3` | Retries after network failures and retryable HTTP statuses. |
| `retryBaseDelayMs` | `number` | `250` | Initial exponential retry delay. |
| `maxRetryDelayMs` | `number` | `5000` | Maximum retry delay; `Retry-After` is honored up to this limit. |
| `onError` | `(error: Error) => void` | `undefined` | Receives failed automatic sends and v2 partial-batch rejections. |

### Flush and close

`flush()` sends all queued events and rejects if a batch cannot be delivered.
Transient failures retain the batch with its original body and idempotency key,
so you can retry by calling `flush()` again. Permanent HTTP rejections are
reported and removed so they do not block later events. `close()` stops browser
capture and flushes before closing the logger.

```typescript
await logger.flush();
await logger.close();
```

### Browser globals

The browser build continues to expose `window.Logged` and `window.logged`.
Use a restricted `lgbr_` browser credential for browser ingestion. V2 browser
clients reject server project keys, and browser credentials require the v2
endpoint.

### Debugging

```typescript
const logger = new Logged({
  apiKey: "YOUR_SERVER_API_KEY",
  debug: true,
});
```

With `debug: true`, the SDK logs failed transport requests and any internal capture exceptions to the console.

---

## TypeScript Support

Full TypeScript definitions are bundled out of the box:

```typescript
import type { ApiVersion, LoggedConfig, LogLevel, LogMetadata, LogPayload } from "@oheoco/logged";
```

---

## License

[MIT](LICENSE)
