from __future__ import annotations

import json
import unittest
from datetime import datetime, timezone
from pathlib import Path

from logged_sdk._validation import validate_and_normalize_event
from logged_sdk.exceptions import ValidationError

ROOT = Path(__file__).resolve().parents[3]
FIXTURES = ROOT / "conformance" / "v2"
FIXTURE_NOW = datetime(2026, 12, 26, 18, 0, tzinfo=timezone.utc)


def load_fixture(relative_path: str) -> dict:
    with (FIXTURES / relative_path).open(encoding="utf-8") as fixture_file:
        return json.load(fixture_file)


class SharedV2ConformanceTests(unittest.TestCase):
    def test_valid_single_event_fixture(self) -> None:
        event = load_fixture("valid/single-event.json")
        normalized = validate_and_normalize_event(event, now=FIXTURE_NOW)
        self.assertEqual(normalized["eventId"], "evt_checkout_01")
        self.assertEqual(normalized["timestamp"], "2026-12-26T17:00:00.000Z")
        self.assertEqual(normalized["environment"], "production")

    def test_valid_batch_fixture_events(self) -> None:
        batch = load_fixture("valid/batch.json")
        events = [
            validate_and_normalize_event(event, now=FIXTURE_NOW)
            for event in batch["events"]
        ]
        self.assertEqual([event["eventId"] for event in events], ["evt_batch_01", "evt_batch_02"])

    def test_invalid_partial_batch_fixture_contains_one_invalid_event(self) -> None:
        batch = load_fixture("invalid/partial-batch.json")
        validate_and_normalize_event(batch["events"][0], now=FIXTURE_NOW)
        with self.assertRaises(ValidationError) as raised:
            validate_and_normalize_event(batch["events"][1], now=FIXTURE_NOW)
        self.assertEqual(raised.exception.code, "INVALID_LOG_LEVEL")

    def test_invalid_timestamp_fixture_is_rejected(self) -> None:
        event = load_fixture("invalid/invalid-timestamp.json")
        with self.assertRaises(ValidationError) as raised:
            validate_and_normalize_event(event, now=FIXTURE_NOW)
        self.assertEqual(raised.exception.code, "INVALID_TIMESTAMP")

    def test_multibyte_message_limit_uses_utf8_bytes(self) -> None:
        with self.assertRaises(ValidationError) as raised:
            validate_and_normalize_event(
                {"level": "info", "message": "\U0001f600" * 2_561},
                now=FIXTURE_NOW,
            )
        self.assertEqual(raised.exception.code, "FIELD_TOO_LARGE")
