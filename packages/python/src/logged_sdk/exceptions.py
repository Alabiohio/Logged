from __future__ import annotations

from typing import Any


class LoggedError(Exception):
    """Base class for SDK errors."""


class ValidationError(LoggedError, ValueError):
    def __init__(self, message: str, *, code: str = "INVALID_EVENT") -> None:
        super().__init__(message)
        self.code = code


class QueueFullError(LoggedError):
    """Raised rather than silently dropping an event from a full local queue."""


class ClientClosedError(LoggedError):
    """Raised when an event is submitted after client shutdown."""


class DeliveryError(LoggedError):
    def __init__(self, message: str, *, cause: BaseException | None = None) -> None:
        super().__init__(message)
        self.cause = cause
        self.retryable = True


class ApiError(LoggedError):
    def __init__(
        self,
        message: str,
        *,
        status: int,
        code: str | None = None,
        body: Any = None,
        retryable: bool = False,
        dropped_events: list[dict[str, Any]] | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.body = body
        self.retryable = retryable
        self.dropped_events = dropped_events or []


class ProtocolError(LoggedError):
    """Raised when a successful HTTP response violates the v2 response contract."""


class PartialBatchError(LoggedError):
    def __init__(self, rejected_events: list[dict[str, Any]]) -> None:
        self.rejected_events = rejected_events
        count = len(rejected_events)
        super().__init__(f"Logged rejected {count} event(s) from a partially accepted batch.")
