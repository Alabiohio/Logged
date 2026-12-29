from __future__ import annotations

import asyncio
import ast
import json
import time
import unittest
from typing import Any
from pathlib import Path
from urllib.request import Request

from logged_sdk import (
    ApiError,
    AsyncLoggedClient,
    ClientClosedError,
    DeliveryError,
    LoggedClient,
    PartialBatchError,
    QueueFullError,
    ValidationError,
)
from logged_sdk._transport import HttpResponse, _NoRedirectHandler


def success_response(count: int, rejected: list[dict[str, Any]] | None = None) -> HttpResponse:
    rejected_events = rejected or []
    return HttpResponse(
        status=202,
        headers={},
        body=json.dumps(
            {
                "success": True,
                "accepted": count - len(rejected_events),
                "queued": count - len(rejected_events),
                "rejected": len(rejected_events),
                "rejectedEvents": rejected_events,
            }
        ).encode(),
    )


class RequestRecorder:
    def __init__(self, responses: list[HttpResponse | BaseException]) -> None:
        self.responses = list(responses)
        self.requests: list[Request] = []
        self.timeouts: list[float] = []

    def __call__(self, request: Request, timeout: float) -> HttpResponse:
        self.requests.append(request)
        self.timeouts.append(timeout)
        response = self.responses.pop(0)
        if isinstance(response, BaseException):
            raise response
        return response


def get_json(request: Request) -> dict[str, Any]:
    return json.loads(request.data.decode("utf-8"))


class LoggedClientTests(unittest.TestCase):
    def test_default_hosted_endpoint(self) -> None:
        client = LoggedClient("server-key")
        self.assertEqual(client._transport.endpoint, "https://logged.oheo.site/api/v2/logs")
        client.close()

    def test_sync_client_batches_and_uses_v2_headers_and_custom_base_url(self) -> None:
        sender = RequestRecorder([success_response(2)])
        client = LoggedClient(
            "server-key",
            base_url="https://logs.example/prefix/",
            batch_size=2,
            _request_sender=sender,
            _sleeper=lambda _: None,
        )
        client.info("started", metadata={"requestId": "req_1"})
        client.info("finished")

        self.assertEqual(len(sender.requests), 1)
        request = sender.requests[0]
        self.assertEqual(request.full_url, "https://logs.example/prefix/api/v2/logs")
        self.assertEqual(request.get_header("Authorization"), "Bearer server-key")
        self.assertEqual(request.get_header("Idempotency-key")[:3], "py_")
        self.assertEqual(request.get_header("X-logged-sdk"), "logged-sdk-python")
        self.assertEqual(request.get_header("X-logged-sdk-version"), "0.1.0")
        self.assertEqual(len(get_json(request)["events"]), 2)
        self.assertEqual(sender.timeouts, [10.0])
        self.assertEqual(client.buffered_count, 0)
        client.close()

    def test_transport_does_not_follow_redirects_with_server_credentials(self) -> None:
        request = Request("https://logs.example/api/v2/logs")
        handler = _NoRedirectHandler()
        self.assertIsNone(handler.redirect_request(request, None, 302, "Found", {}, "https://other.example/"))

    def test_retry_reuses_body_and_idempotency_key(self) -> None:
        retry_response = HttpResponse(
            status=503,
            headers={"Retry-After": "0"},
            body=b'{"error":{"code":"UNAVAILABLE","message":"try again"}}',
        )
        sender = RequestRecorder([retry_response, success_response(1)])
        delays: list[float] = []
        client = LoggedClient(
            "server-key",
            max_retries=1,
            _request_sender=sender,
            _sleeper=delays.append,
        )
        client.info("retry me")
        client.flush()

        self.assertEqual(len(sender.requests), 2)
        self.assertEqual(sender.requests[0].data, sender.requests[1].data)
        self.assertEqual(
            sender.requests[0].get_header("Idempotency-key"),
            sender.requests[1].get_header("Idempotency-key"),
        )
        self.assertEqual(delays, [0.0])
        client.close()

    def test_permanent_api_error_is_reported_and_failed_batch_is_removed(self) -> None:
        sender = RequestRecorder(
            [
                HttpResponse(
                    status=401,
                    headers={},
                    body=b'{"error":{"code":"UNAUTHORIZED","message":"invalid key"}}',
                )
            ]
        )
        client = LoggedClient("bad-key", _request_sender=sender, _sleeper=lambda _: None)
        client.info("not accepted")
        with self.assertRaises(ApiError) as raised:
            client.flush()
        self.assertEqual(raised.exception.status, 401)
        self.assertEqual(len(raised.exception.dropped_events), 1)
        self.assertEqual(client.buffered_count, 0)
        client.close()

    def test_partial_batch_error_reports_rejected_events_after_acknowledgement(self) -> None:
        rejected = [
            {
                "index": 1,
                "error": {
                    "code": "INVALID_LOG_LEVEL",
                    "message": "Field 'level' is invalid.",
                },
            }
        ]
        sender = RequestRecorder([success_response(2, rejected)])
        client = LoggedClient(
            "server-key",
            batch_size=2,
            _request_sender=sender,
            _sleeper=lambda _: None,
        )
        client.info("accepted")
        with self.assertRaises(PartialBatchError) as raised:
            client.log_event({"eventId": "bad-event", "level": "info", "message": "rejected"})
        self.assertEqual(raised.exception.rejected_events, rejected)
        self.assertEqual(client.buffered_count, 0)
        client.close()

    def test_queue_is_bounded_and_reports_full_condition(self) -> None:
        sender = RequestRecorder(
            [
                HttpResponse(
                    status=503,
                    headers={},
                    body=b'{"error":{"code":"UNAVAILABLE","message":"try again"}}',
                )
            ]
        )
        client = LoggedClient(
            "server-key",
            batch_size=1,
            max_queue_size=1,
            max_retries=0,
            _request_sender=sender,
            _sleeper=lambda _: None,
        )
        with self.assertRaises(ApiError):
            client.info("retained after retryable failure")
        with self.assertRaises(QueueFullError):
            client.info("would be dropped")

    def test_event_larger_than_configured_request_limit_is_rejected(self) -> None:
        client = LoggedClient("server-key", max_batch_bytes=300, _request_sender=RequestRecorder([]))
        with self.assertRaises(ValidationError) as raised:
            client.info("x" * 500)
        self.assertEqual(raised.exception.code, "REQUEST_TOO_LARGE")
        self.assertEqual(client.buffered_count, 0)
        client.close()

    def test_batch_is_split_by_utf8_request_size(self) -> None:
        sender = RequestRecorder([success_response(1), success_response(1)])
        client = LoggedClient(
            "server-key",
            max_batch_bytes=300,
            _request_sender=sender,
            _sleeper=lambda _: None,
        )
        client.info("a" * 100)
        client.info("b" * 100)
        self.assertEqual(len(sender.requests), 2)
        self.assertTrue(all(len(request.data) <= 300 for request in sender.requests))
        self.assertTrue(all(len(get_json(request)["events"]) == 1 for request in sender.requests))
        client.close()

    def test_exception_capture_includes_traceback_and_redacts_secrets(self) -> None:
        sender = RequestRecorder([success_response(1)])
        client = LoggedClient(
            "server-key",
            _request_sender=sender,
            _sleeper=lambda _: None,
        )
        try:
            raise RuntimeError("access_token=secret-value")
        except RuntimeError as error:
            client.capture_exception(error, metadata={"password": "dont-send"})
        client.flush()
        event = get_json(sender.requests[0])["events"][0]
        self.assertIn("RuntimeError", event["stack"])
        self.assertNotIn("secret-value", event["message"])
        self.assertEqual(event["metadata"]["password"], "[REDACTED]")
        client.close()

    def test_close_flushes_and_rejects_later_events(self) -> None:
        sender = RequestRecorder([success_response(1)])
        client = LoggedClient(
            "server-key",
            _request_sender=sender,
            _sleeper=lambda _: None,
        )
        client.info("close should flush")
        client.close()
        self.assertEqual(len(sender.requests), 1)
        with self.assertRaises(ClientClosedError):
            client.info("after close")

    def test_partial_batch_flushes_after_interval(self) -> None:
        sender = RequestRecorder([success_response(1)])
        client = LoggedClient(
            "server-key",
            flush_interval=0.01,
            _request_sender=sender,
            _sleeper=lambda _: None,
        )
        client.info("timer flush")
        time.sleep(0.05)
        self.assertEqual(len(sender.requests), 1)
        client.close()

    def test_network_failure_exhaustion_retains_buffer_for_explicit_retry(self) -> None:
        sender = RequestRecorder([ConnectionError("offline"), success_response(1)])
        client = LoggedClient(
            "server-key",
            max_retries=0,
            _request_sender=sender,
            _sleeper=lambda _: None,
        )
        client.info("keep this")
        with self.assertRaises(DeliveryError):
            client.flush()
        self.assertEqual(client.buffered_count, 1)
        client._transport.max_retries = 1
        client.flush()
        self.assertEqual(client.buffered_count, 0)
        self.assertEqual(sender.requests[0].data, sender.requests[1].data)
        client.close()


class AsyncLoggedClientTests(unittest.IsolatedAsyncioTestCase):
    async def test_partial_batch_flushes_after_interval(self) -> None:
        sender = RequestRecorder([success_response(1)])
        client = AsyncLoggedClient(
            "server-key",
            flush_interval=0.01,
            _request_sender=sender,
            _sleeper=lambda _: None,
        )
        await client.info("async timer flush")
        await asyncio.sleep(0.05)
        self.assertEqual(len(sender.requests), 1)
        await client.close()

    async def test_async_client_batches_and_flushes_on_close(self) -> None:
        sender = RequestRecorder([success_response(2)])
        client = AsyncLoggedClient(
            "server-key",
            batch_size=2,
            _request_sender=sender,
            _sleeper=lambda _: None,
        )
        await client.info("first")
        await client.info("second")
        self.assertEqual(len(sender.requests), 1)
        self.assertEqual(len(get_json(sender.requests[0])["events"]), 2)
        await client.close()
        self.assertEqual(client.buffered_count, 0)

    async def test_async_capture_exception(self) -> None:
        sender = RequestRecorder([success_response(1)])
        client = AsyncLoggedClient(
            "server-key",
            _request_sender=sender,
            _sleeper=lambda _: None,
        )
        try:
            raise ValueError("async failure")
        except ValueError as error:
            await client.capture_exception(error)
        await client.flush()
        event = get_json(sender.requests[0])["events"][0]
        self.assertIn("ValueError", event["stack"])
        await client.close()

    async def test_async_context_manager_closes_after_flushing(self) -> None:
        sender = RequestRecorder([success_response(1)])
        async with AsyncLoggedClient(
            "server-key",
            _request_sender=sender,
            _sleeper=lambda _: None,
        ) as client:
            await client.info("context exit")
        self.assertEqual(len(sender.requests), 1)
        with self.assertRaises(ClientClosedError):
            await client.info("after close")


class FrameworkExampleSyntaxTests(unittest.TestCase):
    def test_framework_examples_are_valid_python(self) -> None:
        examples = Path(__file__).resolve().parents[1] / "examples"
        for example in examples.rglob("*.py"):
            with self.subTest(example=example.name):
                ast.parse(example.read_text(encoding="utf-8"), filename=str(example))


if __name__ == "__main__":
    unittest.main()
