# Logged Dart and Flutter mobile client

`logged_sdk` builds and buffers the canonical v2 `{"events":[...]}` batch.
Mobile applications must **not** embed a Logged server API key. The SDK
therefore requires a `LoggedBatchSender` supplied by the app. Use it to send
the unchanged batch through an authenticated backend relay; the relay owns the
Logged credential and returns the v2 HTTP status and JSON response.

```dart
import 'package:logged_sdk/logged_sdk.dart';

final logged = LoggedClient(
  environment: 'production',
  sender: (batch, idempotencyKey) async {
    // Send to your own authenticated API, not directly to Logged with a
    // server project key embedded in the mobile application.
    final response = await appRelay.send(
      batch,
      idempotencyKey: idempotencyKey,
    );
    return LoggedBatchResponse(
      statusCode: response.statusCode,
      headers: response.headers,
      body: response.bodyBytes,
    );
  },
);

await logged.info('Checkout started', fields: {
  'metadata': {'orderId': 'ord_123'},
});
await logged.flush();
await logged.close();
```

The package has no framework or HTTP dependencies, so Flutter apps provide the
sender using their existing authenticated networking layer. The queue is
bounded, in-memory only, and has no periodic background timer. Flush at
appropriate lifecycle points (such as app backgrounding), handle failures, and
do not assume iOS or Android will keep an app alive to finish network work.
Events are never persisted to disk by this SDK, and device, location, user, and
request-body data are not collected automatically.

The client normalizes event IDs and UTC timestamps, defaults `source` to
`client`, redacts common secret-like values, splits batches at 100 events and
256 KiB, and retains the exact request and idempotency key across retry
attempts. A full queue and all delivery/protocol/partial-rejection failures
are surfaced to the caller.

Requires Dart 3.3+. Run package tests from this directory with `dart test`;
tests read fixtures from `../../conformance/v2/`. Native Dart/Flutter execution
has not yet been verified in the current environment.
