from __future__ import annotations

import asyncio
import sys
import traceback
from collections.abc import Mapping
from typing import Any, Callable

from ._transport import RequestSender, Sleeper
from ._validation import MAX_REQUEST_BYTES, serialize_batch, validate_and_normalize_event
from .client import DEFAULT_BASE_URL, LoggedClient
from .exceptions import (
    ApiError,
    DeliveryError,
    PartialBatchError,
    ProtocolError,
    QueueFullError,
    ValidationError,
)


class AsyncLoggedClient(LoggedClient):
    """Async client. Network I/O is delegated to a worker thread."""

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
        super().__init__(
            api_key,
            base_url=base_url,
            environment=environment,
            timeout=timeout,
            batch_size=batch_size,
            max_batch_bytes=max_batch_bytes,
            max_queue_size=max_queue_size,
            flush_interval=flush_interval,
            max_retries=max_retries,
            retry_base_delay=retry_base_delay,
            retry_max_delay=retry_max_delay,
            on_error=on_error,
            _request_sender=_request_sender,
            _sleeper=_sleeper,
        )
        self._async_lock = asyncio.Lock()
        self._flush_task: asyncio.Task[None] | None = None

    @property
    def buffered_count(self) -> int:
        return len(self._queue)

    async def log_event(self, event: Mapping[str, Any]) -> None:
        async with self._async_lock:
            self._ensure_open()
            normalized = validate_and_normalize_event(dict(event), environment=self.environment)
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
                await self._flush_locked()
            else:
                self._schedule_flush()

    async def log(
        self,
        message: str,
        *,
        metadata: Mapping[str, Any] | None = None,
        **fields: Any,
    ) -> None:
        await self._log_level("log", message, metadata, fields)

    async def debug(
        self,
        message: str,
        *,
        metadata: Mapping[str, Any] | None = None,
        **fields: Any,
    ) -> None:
        await self._log_level("debug", message, metadata, fields)

    async def info(
        self,
        message: str,
        *,
        metadata: Mapping[str, Any] | None = None,
        **fields: Any,
    ) -> None:
        await self._log_level("info", message, metadata, fields)

    async def success(
        self,
        message: str,
        *,
        metadata: Mapping[str, Any] | None = None,
        **fields: Any,
    ) -> None:
        await self._log_level("success", message, metadata, fields)

    async def warn(
        self,
        message: str,
        *,
        metadata: Mapping[str, Any] | None = None,
        **fields: Any,
    ) -> None:
        await self._log_level("warn", message, metadata, fields)

    async def warning(
        self,
        message: str,
        *,
        metadata: Mapping[str, Any] | None = None,
        **fields: Any,
    ) -> None:
        await self.warn(message, metadata=metadata, **fields)

    async def error(
        self,
        message: str,
        *,
        metadata: Mapping[str, Any] | None = None,
        **fields: Any,
    ) -> None:
        await self._log_level("error", message, metadata, fields)

    async def capture_exception(
        self,
        exception: BaseException,
        *,
        metadata: Mapping[str, Any] | None = None,
        **fields: Any,
    ) -> None:
        if not isinstance(exception, BaseException):
            raise TypeError("exception must be an exception instance.")
        stack = "".join(traceback.format_exception(type(exception), exception, exception.__traceback__))
        event: dict[str, Any] = {
            "level": "error",
            "message": str(exception) or type(exception).__name__,
            "exception": {
                "type": f"{type(exception).__module__}.{type(exception).__qualname__}",
                "message": str(exception),
                "stack": stack,
            },
            "stack": stack,
        }
        if metadata is not None:
            event["metadata"] = dict(metadata)
        event.update(fields)
        await self.log_event(event)

    async def exception(
        self,
        exception: BaseException | None = None,
        *,
        metadata: Mapping[str, Any] | None = None,
        **fields: Any,
    ) -> None:
        current_exception = exception or sys.exc_info()[1]
        if current_exception is None:
            raise ValueError("exception() requires an exception or an active exception context.")
        await self.capture_exception(current_exception, metadata=metadata, **fields)

    async def flush(self) -> None:
        async with self._async_lock:
            self._ensure_open()
            self._cancel_timer()
            await self._flush_locked()

    async def close(self) -> None:
        async with self._async_lock:
            if self._closed:
                return
            self._cancel_timer()
            await self._flush_locked()
            self._closed = True

    async def __aenter__(self) -> AsyncLoggedClient:
        async with self._async_lock:
            self._ensure_open()
            return self

    async def __aexit__(self, _exc_type: Any, _exc: Any, _tb: Any) -> None:
        await self.close()

    def __enter__(self) -> AsyncLoggedClient:
        raise TypeError("Use 'async with' for AsyncLoggedClient.")

    def __exit__(self, _exc_type: Any, _exc: Any, _tb: Any) -> None:
        raise TypeError("Use 'async with' for AsyncLoggedClient.")

    async def _log_level(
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
        await self.log_event(event)

    def _schedule_flush(self) -> None:
        if self.flush_interval == 0 or self._flush_task is not None or not self._queue:
            return
        self._flush_task = asyncio.create_task(self._flush_after_interval())

    def _cancel_timer(self) -> None:
        task = self._flush_task
        self._flush_task = None
        if task is not None and task is not asyncio.current_task():
            task.cancel()

    async def _flush_after_interval(self) -> None:
        try:
            await asyncio.sleep(self.flush_interval)
            await self.flush()
        except asyncio.CancelledError:
            raise
        except Exception as error:
            self._report_background_error(error)
        finally:
            if self._flush_task is asyncio.current_task():
                self._flush_task = None

    async def _flush_locked(self) -> None:
        while self._queue:
            batch = self._pending or self._make_batch()
            if batch is None:
                raise ValidationError("Buffered events cannot fit within the configured batch size.")
            self._pending = batch
            try:
                response = await asyncio.to_thread(self._transport.send, batch)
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
