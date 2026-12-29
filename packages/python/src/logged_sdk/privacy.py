from __future__ import annotations

import re
import traceback
from collections.abc import Mapping
from typing import Any

REDACTION_PLACEHOLDER = "[REDACTED]"
_SENSITIVE_KEY = re.compile(
    r"(?:password|passwd|secret|token|apikey|accesstoken|refreshtoken|"
    r"authorization|bearer|cookie|sessionid|session|jwt|clientsecret|"
    r"privatekey|credential|auth)"
)
_TOKEN_PATTERNS = (
    re.compile(r"(authorization\s*:\s*)(?:bearer\s*)?([A-Za-z0-9._~+/\-]{4,})", re.I),
    re.compile(r"\bBearer\s+[A-Za-z0-9._~+/\-]{4,}", re.I),
    re.compile(
        r"((?:api[_-]?key|client[_-]?secret|secret|token|access[_-]?token|"
        r"refresh[_-]?token|session[_-]?id|password|passwd|cookie|jwt|"
        r"authorization|bearer)[\s:=]+)"
        r"([A-Za-z0-9._~+/\-]+(?:-[A-Za-z0-9._~+/\-]+)*)",
        re.I,
    ),
)


def redact_string(value: str) -> str:
    value = _TOKEN_PATTERNS[0].sub(r"\1[REDACTED]", value)
    value = _TOKEN_PATTERNS[1].sub(REDACTION_PLACEHOLDER, value)
    return _TOKEN_PATTERNS[2].sub(r"\1[REDACTED]", value)


def redact_value(value: Any, seen: set[int] | None = None) -> Any:
    if isinstance(value, str):
        return redact_string(value)
    if isinstance(value, BaseException):
        stack = "".join(traceback.format_exception(type(value), value, value.__traceback__))
        return {
            "name": type(value).__name__,
            "message": redact_string(str(value)),
            "stack": redact_string(stack),
        }
    if not isinstance(value, (Mapping, list, tuple)):
        return value

    if seen is None:
        seen = set()
    identity = id(value)
    if identity in seen:
        return "[Circular]"
    seen.add(identity)

    try:
        if isinstance(value, Mapping):
            output: dict[str, Any] = {}
            for key, nested in value.items():
                string_key = str(key)
                normalized_key = re.sub(r"[^a-z0-9]", "", string_key.lower())
                output[string_key] = (
                    REDACTION_PLACEHOLDER
                    if _SENSITIVE_KEY.search(normalized_key)
                    else redact_value(nested, seen)
                )
            return output
        return [redact_value(item, seen) for item in value]
    finally:
        seen.remove(identity)
