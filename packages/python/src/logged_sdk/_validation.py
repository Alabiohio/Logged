from __future__ import annotations

import json
import re
from datetime import datetime, timedelta, timezone
from typing import Any
from uuid import uuid4

from .exceptions import ValidationError
from .privacy import redact_value

LOG_LEVELS = frozenset({"log", "debug", "info", "success", "warn", "error"})
ENVIRONMENTS = frozenset({"development", "staging", "production"})
MAX_REQUEST_BYTES = 262_144
_TIMESTAMP = re.compile(
    r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$"
)
_STRING_LIMITS = {
    "source": 64,
    "url": 2_048,
    "pathname": 2_048,
    "stack": 51_200,
    "release": 256,
    "serverName": 256,
    "traceId": 256,
    "spanId": 256,
    "transaction": 256,
}
_OBJECT_LIMITS = {
    "metadata": 51_200,
    "tags": 16_384,
    "contexts": 16_384,
    "exception": 51_200,
}


def _encoded_json(value: Any) -> bytes:
    try:
        return json.dumps(
            value,
            ensure_ascii=False,
            separators=(",", ":"),
            allow_nan=False,
        ).encode("utf-8")
    except (TypeError, ValueError, UnicodeEncodeError) as error:
        raise ValidationError("Event contains a value that cannot be encoded as JSON.") from error


def _utf8_length(value: str, field: str) -> int:
    try:
        return len(value.encode("utf-8"))
    except UnicodeEncodeError as error:
        raise ValidationError(f"Field '{field}' contains invalid Unicode.", code="INVALID_FIELD") from error


def _normalize_timestamp(value: Any, now: datetime) -> str:
    if not isinstance(value, str) or not _TIMESTAMP.fullmatch(value):
        raise ValidationError(
            "Field 'timestamp' must be a valid ISO-8601 timestamp no more than 5 minutes in the future.",
            code="INVALID_TIMESTAMP",
        )
    try:
        parsed = datetime.fromisoformat(value[:-1] + "+00:00" if value.endswith("Z") else value)
    except ValueError as error:
        raise ValidationError(
            "Field 'timestamp' must be a valid ISO-8601 timestamp no more than 5 minutes in the future.",
            code="INVALID_TIMESTAMP",
        ) from error
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise ValidationError(
            "Field 'timestamp' must include a timezone.",
            code="INVALID_TIMESTAMP",
        )
    if parsed > now + timedelta(minutes=5):
        raise ValidationError(
            "Field 'timestamp' must be no more than 5 minutes in the future.",
            code="INVALID_TIMESTAMP",
        )
    utc = parsed.astimezone(timezone.utc)
    milliseconds = utc.microsecond // 1000
    return utc.replace(microsecond=milliseconds * 1000).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def validate_and_normalize_event(
    event: Any,
    *,
    environment: str | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    if not isinstance(event, dict):
        raise ValidationError("Event must be a JSON object.")

    normalized = redact_value(event)
    for key in normalized:
        if not isinstance(key, str):
            raise ValidationError("Event keys must be strings.")

    level = normalized.get("level")
    if not isinstance(level, str) or level not in LOG_LEVELS:
        raise ValidationError("Field 'level' must be one of log, debug, info, success, warn, or error.", code="INVALID_LOG_LEVEL")

    message = normalized.get("message")
    if not isinstance(message, str) or not message:
        raise ValidationError("Field 'message' must be a non-empty string.", code="INVALID_MESSAGE")
    if _utf8_length(message, "message") > 10_240:
        raise ValidationError("Field 'message' exceeds the 10 KB UTF-8 limit.", code="FIELD_TOO_LARGE")

    event_id = normalized.get("eventId")
    if event_id is not None and (
        not isinstance(event_id, str)
        or not event_id
        or _utf8_length(event_id, "eventId") > 128
    ):
        raise ValidationError("Field 'eventId' must be a non-empty string of at most 128 UTF-8 bytes.", code="INVALID_EVENT_ID")

    current_time = now or datetime.now(timezone.utc)
    timestamp = normalized.get("timestamp")
    if timestamp is None:
        if "timestamp" in normalized:
            raise ValidationError("Field 'timestamp' must be a valid ISO-8601 timestamp.", code="INVALID_TIMESTAMP")
        timestamp = current_time.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    else:
        timestamp = _normalize_timestamp(timestamp, current_time)

    if normalized.get("environment") is None and environment is not None:
        normalized["environment"] = environment
    selected_environment = normalized.get("environment")
    if selected_environment is not None and (
        not isinstance(selected_environment, str) or selected_environment not in ENVIRONMENTS
    ):
        raise ValidationError(
            "Field 'environment' must be development, staging, or production.",
            code="INVALID_ENVIRONMENT",
        )

    for field, max_bytes in _STRING_LIMITS.items():
        value = normalized.get(field)
        if value is not None:
            if not isinstance(value, str):
                raise ValidationError(f"Field '{field}' must be a string.", code="INVALID_FIELD")
            if _utf8_length(value, field) > max_bytes:
                raise ValidationError(f"Field '{field}' exceeds the {max_bytes} byte UTF-8 limit.", code="FIELD_TOO_LARGE")

    for field, max_bytes in _OBJECT_LIMITS.items():
        value = normalized.get(field)
        if value is not None:
            if not isinstance(value, dict):
                raise ValidationError(f"Field '{field}' must be a JSON object.", code="INVALID_FIELD")
            if len(_encoded_json(value)) > max_bytes:
                raise ValidationError(
                    f"Field '{field}' exceeds the {max_bytes} byte serialized UTF-8 limit.",
                    code="FIELD_TOO_LARGE",
                )

    normalized["eventId"] = event_id or f"evt_{uuid4().hex}"
    normalized["timestamp"] = timestamp
    if "environment" not in normalized and environment is not None:
        normalized["environment"] = environment
    if normalized.get("source") is None:
        normalized["source"] = "server"
    _encoded_json(normalized)
    return normalized


def serialize_batch(events: list[dict[str, Any]]) -> bytes:
    return _encoded_json({"events": events})
