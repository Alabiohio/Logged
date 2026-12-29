# Logged Swift mobile client

`LoggedMobile` is a Swift Package Manager library for preparing and buffering
Logged v2 event batches. Mobile apps must **not** embed a Logged server API key.
The client therefore requires an app-provided `LoggedBatchSender`; implement it
to call an authenticated backend relay that forwards the unchanged
`{"events":[...]}` body to `POST /api/v2/logs`. The relay owns the Logged
credential and must return the v2 HTTP status and response body.

```swift
import LoggedMobile

struct AppRelay: LoggedBatchSender {
    func send(batch: Data, idempotencyKey: String) async throws -> LoggedBatchResponse {
        // Send the batch to your own authenticated API. Never put a Logged
        // server API key in the mobile binary.
        try await appRelay.send(batch, idempotencyKey: idempotencyKey)
    }
}

let client = LoggedClient(
    configuration: try LoggedClientConfiguration(environment: "production"),
    sender: AppRelay()
)
try await client.info("App foregrounded", fields: [
    "metadata": .object(["screen": .string("checkout")])
])
try await client.flush()
try await client.close()
```

The package uses only Foundation and has no automatic background timer or
disk-backed queue. Events are redacted and held in a bounded in-memory queue;
the app must explicitly flush at suitable lifecycle points (for example, when
entering the background) and handle flush failures. iOS may suspend or terminate
an app before asynchronous work completes, so a flush request is best effort,
not a guarantee of delivery. The sender is responsible for authenticating to
the app's relay and enforcing its own privacy and network policy.

The client limits requests to 100 events and 256 KiB, retains an identical
serialized batch and idempotency key across retry attempts, and reports queue,
API, protocol, and partial-rejection failures. No automatic device, location,
user, or request-body data is collected. Do not send sensitive or unnecessary
personal data.

Requires iOS 15+ or macOS 12+ and Swift 5.9+. Tests use the shared v2 fixtures:

```sh
swift test --package-path packages/swift
```

The package and its tests are source-authored; native Swift compilation and
runtime tests have not yet been run in the current environment.
