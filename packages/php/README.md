# Logged PHP SDK

The synchronous PHP SDK sends structured events to the Logged v2 ingestion API.
It supports PHP 8.1 and later and has no runtime Composer dependencies.

```php
<?php
require __DIR__ . '/vendor/autoload.php';

use Logged\Sdk\LoggedClient;

$logger = new LoggedClient($_ENV['LOGGED_API_KEY'], [
    'environment' => 'production',
]);

try {
    $logger->info('Application started', [
        'metadata' => ['service' => 'checkout'],
    ]);
    try {
        processPayment();
    } catch (Throwable $exception) {
        $logger->captureException($exception, [
            'metadata' => ['operation' => 'payment'],
        ]);
    }
} finally {
    $logger->close();
}
```

Server project API keys must stay in trusted server-side code; never embed them
in a browser or mobile application. For a local checkout, register
`packages/php` as a Composer `path` repository in your application and require
`logged/php-sdk` at its development version.

## Configuration and delivery

The constructor accepts the API key and an optional associative options array:

| Option | Default | Description |
| --- | --- | --- |
| `base_url` | `https://logged.oheo.site` | Hosted API URL or self-hosted URL/path prefix. The SDK appends `/api/v2/logs`. |
| `environment` | `null` | `development`, `staging`, or `production`. |
| `timeout` | `10` seconds | HTTP timeout per request attempt. |
| `batch_size` | `100` | Events per request, from 1 to 100. |
| `max_batch_bytes` | `262144` | Maximum UTF-8 request size, not above the API's 256 KiB limit. |
| `max_queue_size` | `1000` | Bounded local queue capacity. A full queue throws `QueueFullException` without dropping events. |
| `flush_interval` | `0.1` seconds | Flushes a partial batch on the next SDK call after this delay. PHP's standard runtime has no background timer; call `flush()` to send immediately. Set to `0` to disable interval checks. |
| `max_retries` | `3` | Retries network errors and HTTP 408, 425, 429, 500, 502, 503, and 504. |
| `retry_base_delay` | `0.25` seconds | Initial exponential retry delay, with jitter. |
| `retry_max_delay` | `5` seconds | Maximum delay; numeric and date-form `Retry-After` values are honored up to this limit. |

`log`, `debug`, `info`, `success`, `warn`/`warning`, and `error` accept a
message and optional event fields. `logEvent()` accepts the v2 event object
directly. `flush()` sends buffered events; `close()` flushes before preventing
future submissions. A failed retryable delivery retains its serialized body
and idempotency key. Permanent API failures expose `ApiException::$droppedEvents`;
partial server-side rejection throws `PartialBatchException` after accepted
events have been acknowledged.

The SDK generates stable event IDs and UTC millisecond timestamps, validates
the v2 field and batch limits, captures `Throwable` messages and traces, and
redacts common secret-like keys and token assignments before serialization.

## Errors

Catch `LoggedException` for SDK errors, or use `ValidationException`,
`QueueFullException`, `ClientClosedException`, `DeliveryException`,
`ApiException`, `ProtocolException`, and `PartialBatchException` for specific
failure cases.

## Example and tests

See [`examples/basic.php`](examples/basic.php). Run the dependency-free test
suite with `php tests/run.php` from this directory. It reads all shared v2
conformance fixtures and covers batching, limits, retries, redaction, exception
capture, partial failures, and lifecycle behavior.
