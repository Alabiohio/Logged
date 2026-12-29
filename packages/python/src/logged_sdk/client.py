from __future__ import annotations

import logging
import sys
import threading
import traceback
from collections.abc import Mapping
from math import isfinite
from typing import Any, Callable
from uuid import uuid4

from ._transport import HttpTransport, PendingBatch, RequestSender, Sleeper
from ._validation import MAX_REQUEST_BYTES, serialize_batch, validate_and_normalize_event
from .exceptions import (
    ApiError,
    ClientClosedError,
    DeliveryError,
    PartialBatchError,
    ProtocolError,
    QueueFullError,
    ValidationError,
)

DEFAULT_BASE_URL = "https://logged.oheo.site"
_LOGGER = logging.getLogger("logged_sdk")


class LoggedClient:
    """Thread-safe synchronous client for the Logged v2 ingestion API."""

    def __init__(
        self,
        api_key: str,
        *,
        base_url: str = DEFAULT_BASE_URL,
        environment: str | None = None,
        timeout: float = 10.0,
        batch_size: int = 100,
        max_batch_bytes: int = MAX_REQUEST_BYTES,
        max_queue_size: int = 1_000,
        flush_interval: float = 0.1,
        max_retries: int = 3,
        retry_base_delay: float = 0.25,
        retry_max_delay: float = 5.0,
        on_error: Callable[[BaseException], None] | None = None,
        _request_sender: RequestSender | None = None,
        _sleeper: Sleeper | None = None,
    ) -> None:
        if not isinstance(api_key, str) or not api_key.strip():
            raise ValueError("api_key must be a non-empty string.")
        if environment is not None and (
            not isinstance(environment, str)
            or environment not in {"development", "staging", "production"}
        ):
            raise ValueError("environment must be development, staging, or production.")
        if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not isfinite(timeout) or timeout <= 0:
            raise ValueError("timeout must be greater than zero.")
        if isinstance(batch_size, bool) or not isinstance(batch_size, int) or not 1 <= batch_size <= 100:
            raise ValueError("batch_size must be between 1 and 100.")
        if (
            isinstance(max_batch_bytes, bool)
            or not isinstance(max_batch_bytes, int)
            or not 1 <= max_batch_bytes <= MAX_REQUEST_BYTES
        ):
            raise ValueError(f"max_batch_bytes must be between 1 and {MAX_REQUEST_BYTES}.")
        if isinstance(max_queue_size, bool) or not isinstance(max_queue_size, int) or max_queue_size < 1:
            raise ValueError("max_queue_size must be a positive integer.")
        if (
            isinstance(flush_interval, bool)
            or not isinstance(flush_interval, (int, float))
            or not isfinite(flush_interval)
            or flush_interval < 0
        ):
            raise ValueError("flush_interval must be a finite non-negative number of seconds.")
        if isinstance(max_retries, bool) or not isinstance(max_retries, int) or not 0 <= max_retries <= 10:
            raise ValueError("max_retries must be between 0 and 10.")
        if (
            isinstance(retry_base_delay, bool)
            or not isinstance(retry_base_delay, (int, float))
            or not isfinite(retry_base_delay)
            or isinstance(retry_max_delay, bool)
            or not isinstance(retry_max_delay, (int, float))
            or not isfinite(retry_max_delay)
            or retry_base_delay < 0
            or retry_max_delay < 0
        ):
            raise ValueError("Retry delays must not be negative.")
        if on_error is not None and not callable(on_error):
            raise TypeError("on_error must be callable.")

        self.environment = environment
        self.batch_size = batch_size
        self.max_batch_bytes = max_batch_bytes
        self.max_queue_size = max_queue_size
        self.flush_interval = float(flush_interval)
        self.on_error = on_error
        self._queue: list[dict[str, Any]] = []
        self._pending: PendingBatch | None = None
        self._closed = False
        self._lock = threading.RLock()
        self._flush_timer: threading.Timer | None = None
        transport_args: dict[str, Any] = {
            "api_key": api_key,
            "base_url": base_url,
            "timeout": timeout,
            "max_retries": max_retries,
            "retry_base_delay": retry_base_delay,
            "retry_max_delay": retry_max_delay,
        }
        if _request_sender is not None:
            transport_args["request_sender"] = _request_sender
        if _sleeper is not None:
            transport_args["sleeper"] = _sleeper
        self._transport = HttpTransport(**transport_args)

    @property
    def buffered_count(self) -> int:
        with self._lock:
            return len(self._queue)

    def log_event(self, event: Mapping[str, Any]) -> None:
        with self._lock:
            self._ensure_open()
            normalized = validate_and_normalize_event(
                dict(event),
                environment=self.environment,
            )
            if len(serialize_batch([normalized])) > self.max_batch_bytes:
                raise ValidationError(
                    f"Event exceeds the {self.max_batch_bytes} byte batch request limit.",
                    code="REQUEST_TOO_LARGE",
                )
            if len(self._queue) >= self.max_queue_size:
                raise QueueFullError(
                    f"Local event queue is full ({self.max_queue_size}); flush the client before adding more events."
                )
            self._queue.append(normalized)
            if self._should_flush():
                self._cancel_timer()
                self._flush_locked()
            else:
                self._schedule_flush()

    def log(
        self,
        message: str,
        *,
        metadata: Mapping[str, Any] | None = None,
        **fields: Any,
    ) -> None:
        self._log_level("log", message, metadata, fields)

    def debug(
        self,
        message: str,
        *,
        metadata: Mapping[str, Any] | None = None,
        **fields: Any,
    ) -> None:
        self._log_level("debug", message, metadata, fields)

    def info(
        self,
        message: str,
        *,
        metadata: Mapping[str, Any] | None = None,
        **fields: Any,
    ) -> None:
        self._log_level("info", message, metadata, fields)

    def success(
        self,
        message: str,
        *,
        metadata: Mapping[str, Any] | None = None,
        **fields: Any,
    ) -> None:
        self._log_level("success", message, metadata, fields)

    def warn(
        self,
        message: str,
        *,
        metadata: Mapping[str, Any] | None = None,
        **fields: Any,
    ) -> None:
        self._log_level("warn", message, metadata, fields)

    def warning(
        self,
        message: str,
        *,
        metadata: Mapping[str, Any] | None = None,
        **fields: Any,
    ) -> None:
        self.warn(message, metadata=metadata, **fields)

    def error(
        self,
        message: str,
        *,
        metadata: Mapping[str, Any] | None = None,
        **fields: Any,
    ) -> None:
        self._log_level("error", message, metadata, fields)

    def capture_exception(
        self,
        exception: BaseException,
        *,
        metadata: Mapping[str, Any] | None = None,
        **fields: Any,
    ) -> None:
        if not isinstance(exception, BaseException):
            raise TypeError("exception must be an exception instance.")
        stack = "".join(traceback.format_exception(type(exception), exception, exception.__traceback__))
        exception_data = {
            "type": f"{type(exception).__module__}.{type(exception).__qualname__}",
            "message": str(exception),
            "stack": stack,
        }
        event: dict[str, Any] = {
            "level": "error",
            "message": str(exception) or type(exception).__name__,
            "exception": exception_data,
            "stack": stack,
        }
        if metadata is not None:
            event["metadata"] = dict(metadata)
        event.update(fields)
        self.log_event(event)

    def exception(
        self,
        exception: BaseException | None = None,
        *,
        metadata: Mapping[str, Any] | None = None,
        **fields: Any,
    ) -> None:
        current_exception = exception or sys.exc_info()[1]
        if current_exception is None:
            raise ValueError("exception() requires an exception or an active exception context.")
        self.capture_exception(current_exception, metadata=metadata, **fields)

    def flush(self) -> None:
        with self._lock:
            self._ensure_open()
            self._cancel_timer()
            self._flush_locked()

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._cancel_timer()
            self._flush_locked()
            self._closed = True

    def __enter__(self) -> LoggedClient:
        with self._lock:
            self._ensure_open()
        return self

    def __exit__(self, _exc_type: Any, _exc: Any, _tb: Any) -> None:
        self.close()

    def _log_level(
        self,
        level: str,
        message: str,
        metadata: Mapping[str, Any] | None,
        fields: dict[str, Any],
    ) -> None:
        event: dict[str, Any] = {"level": level, "message": message}
        if metadata is not None:
            event["metadata"] = dict(metadata)
        event.update(fields)
        self.log_event(event)

    def _ensure_open(self) -> None:
        if self._closed:
            raise ClientClosedError("Logged client is closed.")

    def _schedule_flush(self) -> None:
        if self.flush_interval == 0 or self._flush_timer is not None or not self._queue:
            return
        self._flush_timer = threading.Timer(self.flush_interval, self._flush_from_timer)
        self._flush_timer.daemon = True
        self._flush_timer.start()

    def _cancel_timer(self) -> None:
        timer = self._flush_timer
        self._flush_timer = None
        if timer is not None:
            timer.cancel()

    def _flush_from_timer(self) -> None:
        with self._lock:
            self._flush_timer = None
            if self._closed or not self._queue:
                return
            try:
                self._flush_locked()
            except Exception as error:
                self._report_background_error(error)

    def _report_background_error(self, error: BaseException) -> None:
        if self.on_error is not None:
            self.on_error(error)
        else:
            _LOGGER.error(
                "Background flush failed; buffered events are retained when delivery is retryable.",
                exc_info=(type(error), error, error.__traceback__),
            )

    def _should_flush(self) -> bool:
        if len(self._queue) >= self.batch_size:
            return True
        batch = self._make_batch()
        if batch is None:
            return False
        return (
            len(batch.events) < len(self._queue)
            or len(serialize_batch(self._queue)) >= self.max_batch_bytes
        )

    def _make_batch(self) -> PendingBatch | None:
        selected: list[dict[str, Any]] = []
        for event in self._queue[: self.batch_size]:
            candidate = selected + [event]
            body = serialize_batch(candidate)
            if len(body) > self.max_batch_bytes:
                break
            selected = candidate
        if not selected:
            return None
        return PendingBatch(
            body=serialize_batch(selected),
            idempotency_key=f"py_{uuid4().hex}",
            events=tuple(selected),
        )

    def _acknowledge(self, batch: PendingBatch) -> None:
        del self._queue[: len(batch.events)]
        self._pending = None

    def _flush_locked(self) -> None:
        while self._queue:
            batch = self._pending or self._make_batch()
            if batch is None:
                raise ValidationError("Buffered events cannot fit within the configured batch size.")
            self._pending = batch
            try:
                response = self._transport.send(batch)
            except ApiError as error:
                if not error.retryable:
                    error.dropped_events = list(batch.events)
                    self._acknowledge(batch)
                raise
            except (DeliveryError, ProtocolError):
                raise

            rejected = response["rejectedEvents"]
            if len(rejected) + response["accepted"] != len(batch.events):
                raise ProtocolError("Logged returned event counts that do not match the submitted batch.")
            self._acknowledge(batch)
            if rejected:
                raise PartialBatchError(rejected)

