# Logged Python SDK

The Python SDK sends structured events to the Logged v2 ingestion endpoint.
It requires Python 3.10+ and has no runtime dependencies. The package is not
published yet; from the repository root, install the current source with:

```bash
python -m pip install -e packages/python
```

Use a server project API key only in trusted server-side code. Do not expose it
in a browser or mobile application.

## Synchronous client

```python
import os

from logged_sdk import LoggedClient

with LoggedClient(
    os.environ["LOGGED_API_KEY"],
    environment="production",
) as logger:
    logger.info("Application started", metadata={"service": "checkout"})

    try:
        process_payment()
    except Exception as error:
        logger.capture_exception(error, metadata={"operation": "payment"})
```

`log`, `debug`, `info`, `success`, `warn`/`warning`, and `error` are available.
`log_event()` accepts a v2 event object directly. `flush()` sends buffered
events; `close()` flushes and then prevents further submissions. Both
synchronous and asynchronous clients support context managers.

## Asynchronous client

```python
import os

from logged_sdk import AsyncLoggedClient

async with AsyncLoggedClient(
    os.environ["LOGGED_API_KEY"],
    environment="production",
) as logger:
    await logger.info("Background job started", metadata={"jobId": "job_123"})

    try:
        await run_job()
    except Exception as error:
        await logger.capture_exception(error, metadata={"jobId": "job_123"})
```

The async client exposes awaitable logging, `flush()`, `close()`, and exception
capture methods. Its blocking standard-library HTTP transport runs in a worker
thread so it does not block the event loop.

## Configuration and delivery

Both clients accept:

| Option | Default | Description |
| --- | --- | --- |
| `base_url` | `https://logged.oheo.site` | Hosted API URL or self-hosted URL/path prefix. The SDK appends `/api/v2/logs`. |
| `environment` | `None` | `development`, `staging`, or `production`. |
| `timeout` | `10` seconds | Timeout per HTTP attempt. |
| `batch_size` | `100` | Events per request, from 1 to 100. |
| `max_batch_bytes` | `262144` | Maximum serialized UTF-8 request size. |
| `max_queue_size` | `1000` | Bounded local queue capacity. |
| `flush_interval` | `0.1` seconds | Flushes a non-full batch after this delay; set to `0` to disable the timer. |
| `max_retries` | `3` | Retries after network failures and retryable HTTP statuses. |
| `retry_base_delay` | `0.25` seconds | Initial exponential retry delay. |
| `retry_max_delay` | `5` seconds | Maximum delay; `Retry-After` is honored up to this limit. |

Events are sent when a batch reaches its count/byte limit, when the
`flush_interval` elapses, or when `flush()` or `close()` is called. The local
queue is bounded: `QueueFullError` is raised without dropping existing events.
Background delivery errors are sent to the optional `on_error` callback; when
no callback is supplied, they are written to the `logged_sdk` Python logger.
Network failures and retryable HTTP failures retain the pending batch and its
idempotency key for the next flush. Non-retryable `ApiError` exceptions expose
the discarded batch on `error.dropped_events`; partial rejection raises
`PartialBatchError` with `error.rejected_events`.

The SDK redacts common secret-like metadata keys and token assignments in
strings before serialization. Applications should still avoid sending
credentials or unnecessary personal data.

## Framework integrations

Examples are provided for [Django](examples/django/middleware.py),
[Flask](examples/flask/app.py), and
[FastAPI](examples/fastapi/app.py). Each uses `LOGGED_API_KEY` from the process
environment and captures uncaught application exceptions without including
request bodies.

## Errors

Catch `LoggedError` for SDK errors, or use the more specific `ValidationError`,
`QueueFullError`, `DeliveryError`, `ApiError`, `ProtocolError`, and
`PartialBatchError` classes. A failed manual `flush()` reports delivery errors
to the caller instead of silently discarding the buffered batch.
