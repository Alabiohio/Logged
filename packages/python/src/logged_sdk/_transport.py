from __future__ import annotations

import json
import random
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any, Callable
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from .exceptions import ApiError, DeliveryError, ProtocolError
from ._version import __version__

RETRYABLE_STATUSES = frozenset({408, 425, 429, 500, 502, 503, 504})


@dataclass(frozen=True)
class HttpResponse:
    status: int
    headers: dict[str, str]
    body: bytes


@dataclass(frozen=True)
class PendingBatch:
    body: bytes
    idempotency_key: str
    events: tuple[dict[str, Any], ...]


RequestSender = Callable[[Request, float], HttpResponse]
Sleeper = Callable[[float], None]


class _NoRedirectHandler(HTTPRedirectHandler):
    def redirect_request(
        self,
        request: Request,
        response: Any,
        code: int,
        message: str,
        headers: Any,
        new_url: str,
    ) -> None:
        return None


def _urlopen_sender(request: Request, timeout: float) -> HttpResponse:
    try:
        with build_opener(_NoRedirectHandler()).open(request, timeout=timeout) as response:
            return HttpResponse(
                status=response.status,
                headers=dict(response.headers.items()),
                body=response.read(),
            )
    except HTTPError as error:
        return HttpResponse(
            status=error.code,
            headers=dict(error.headers.items()) if error.headers else {},
            body=error.read(),
        )


class HttpTransport:
    def __init__(
        self,
        *,
        api_key: str,
        base_url: str,
        timeout: float,
        max_retries: int,
        retry_base_delay: float,
        retry_max_delay: float,
        request_sender: RequestSender | None = None,
        sleeper: Sleeper = time.sleep,
    ) -> None:
        parsed = urlsplit(base_url)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ValueError("base_url must be an absolute HTTP or HTTPS URL.")
        if parsed.username is not None or parsed.password is not None:
            raise ValueError("base_url must not contain credentials.")
        if parsed.query or parsed.fragment:
            raise ValueError("base_url must not contain a query string or fragment.")

        self.endpoint = f"{base_url.rstrip('/')}/api/v2/logs"
        self.api_key = api_key
        self.timeout = timeout
        self.max_retries = max_retries
        self.retry_base_delay = retry_base_delay
        self.retry_max_delay = retry_max_delay
        self._request_sender = request_sender or _urlopen_sender
        self._sleep = sleeper

    def send(self, batch: PendingBatch) -> dict[str, Any]:
        for attempt in range(self.max_retries + 1):
            request = Request(
                self.endpoint,
                data=batch.body,
                method="POST",
                headers={
                    "Authorization": f"Bearer {self.api_key}",
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                    "Idempotency-Key": batch.idempotency_key,
                    "X-Logged-SDK": "logged-sdk-python",
                    "X-Logged-SDK-Version": __version__,
                },
            )
            try:
                response = self._request_sender(request, self.timeout)
            except (TimeoutError, OSError, URLError) as error:
                if attempt >= self.max_retries:
                    raise DeliveryError(
                        f"Unable to deliver batch after {attempt + 1} attempt(s): {error}",
                        cause=error,
                    ) from error
                self._sleep(self._backoff(attempt, None))
                continue

            if 200 <= response.status < 300:
                return self._parse_success(response)

            error = self._parse_api_error(response)
            if response.status not in RETRYABLE_STATUSES or attempt >= self.max_retries:
                raise error
            self._sleep(self._backoff(attempt, response.headers))

        raise DeliveryError("Unable to deliver batch after exhausting retries.")

    def _parse_success(self, response: HttpResponse) -> dict[str, Any]:
        try:
            payload = json.loads(response.body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise ProtocolError("Logged returned a successful response that was not valid JSON.") from error
        if not isinstance(payload, dict) or payload.get("success") is not True:
            raise ProtocolError("Logged returned a successful HTTP status with an invalid v2 response.")
        accepted = payload.get("accepted")
        queued = payload.get("queued")
        rejected_count = payload.get("rejected")
        rejected = payload.get("rejectedEvents")
        if (
            not isinstance(accepted, int)
            or isinstance(accepted, bool)
            or accepted < 0
            or not isinstance(queued, int)
            or isinstance(queued, bool)
            or queued < 0
            or queued > accepted
            or not isinstance(rejected_count, int)
            or isinstance(rejected_count, bool)
            or rejected_count < 0
            or not isinstance(rejected, list)
            or rejected_count != len(rejected)
        ):
            raise ProtocolError("Logged returned a successful HTTP status with an invalid v2 response.")
        return payload

    def _parse_api_error(self, response: HttpResponse) -> ApiError:
        try:
            body = json.loads(response.body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            body = None

        error_body = body.get("error") if isinstance(body, dict) else None
        code = error_body.get("code") if isinstance(error_body, dict) else None
        message = error_body.get("message") if isinstance(error_body, dict) else None
        if not isinstance(message, str):
            message = f"Logged returned HTTP {response.status}."
        return ApiError(
            message,
            status=response.status,
            code=code if isinstance(code, str) else None,
            body=body,
            retryable=response.status in RETRYABLE_STATUSES,
        )

    def _backoff(self, attempt: int, headers: dict[str, str] | None) -> float:
        retry_after = self._retry_after(headers or {})
        if retry_after is not None:
            return min(retry_after, self.retry_max_delay)
        exponential = self.retry_base_delay * (2**attempt)
        jitter = random.uniform(0, exponential * 0.25)
        return min(exponential + jitter, self.retry_max_delay)

    @staticmethod
    def _retry_after(headers: dict[str, str]) -> float | None:
        value = next((value for key, value in headers.items() if key.lower() == "retry-after"), None)
        if value is None:
            return None
        try:
            return max(0.0, float(value))
        except ValueError:
            try:
                retry_time = parsedate_to_datetime(value)
                if retry_time.tzinfo is None:
                    retry_time = retry_time.replace(tzinfo=timezone.utc)
                return max(0.0, (retry_time - datetime.now(timezone.utc)).total_seconds())
            except (TypeError, ValueError, OverflowError):
                return None
