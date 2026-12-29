# frozen_string_literal: true

require "json"
require "minitest/autorun"
require "pathname"
require_relative "../lib/logged_sdk"

class LoggedSDKClientTest < Minitest::Test
  FIXTURE_ROOT = Pathname.new(File.expand_path("../../../conformance/v2", __dir__))

  def fixture(path)
    JSON.parse((FIXTURE_ROOT / path).read)
  end

  def success_response(count, rejected: [])
    {
      "success" => true,
      "accepted" => count - rejected.length,
      "queued" => count - rejected.length,
      "rejected" => rejected.length,
      "rejectedEvents" => rejected,
      "events" => [],
      "requestId" => "req_test"
    }
  end

  def response(status, body, headers = {})
    LoggedSDK::HttpResponse.new(status: status, headers: headers, body: JSON.generate(body))
  end

  def client(**options, &sender)
    LoggedSDK::Client.new(
      api_key: "test-secret",
      flush_interval: 0,
      request_sender: sender,
      sleeper: ->(_duration) {},
      **options
    )
  end

  def test_shared_valid_single_fixture_normalizes_event
    event = fixture("valid/single-event.json")
    client = LoggedSDK::Client.new(api_key: "test-secret", flush_interval: 0)
    normalized = LoggedSDK::EventContract.normalize(
      event,
      environment: nil,
      api_key: "test-secret",
      now: Time.iso8601("2026-12-26T18:00:00Z")
    )
    assert_equal "evt_checkout_01", normalized["eventId"]
    assert_equal "2026-12-26T17:00:00.000Z", normalized["timestamp"]
    assert_equal "production", normalized["environment"]
  ensure
    client&.close
  end

  def test_shared_valid_batch_fixture_events
    events = fixture("valid/batch.json").fetch("events")
    normalized = events.map do |event|
      LoggedSDK::EventContract.normalize(event, environment: nil, api_key: "test-secret")
    end
    assert_equal %w[evt_batch_01 evt_batch_02], normalized.map { |event| event["eventId"] }
  end

  def test_partial_batch_fixture_contains_invalid_level
    events = fixture("invalid/partial-batch.json").fetch("events")
    assert_equal "Valid event", LoggedSDK::EventContract.normalize(events.first, environment: nil, api_key: "test-secret")["message"]
    error = assert_raises(LoggedSDK::ValidationError) do
      LoggedSDK::EventContract.normalize(events.last, environment: nil, api_key: "test-secret")
    end
    assert_equal "INVALID_LOG_LEVEL", error.code
  end

  def test_invalid_timestamp_fixture_is_rejected
    error = assert_raises(LoggedSDK::ValidationError) do
      LoggedSDK::EventContract.normalize(fixture("invalid/invalid-timestamp.json"), environment: nil, api_key: "test-secret")
    end
    assert_equal "INVALID_TIMESTAMP", error.code
  end

  def test_custom_path_envelope_headers_ids_and_millisecond_timestamps
    captured = nil
    sdk = client(base_url: "https://example.test/tenant/prefix", batch_size: 1, environment: "production", timeout: 1.5) do |uri, request, timeout|
      captured = [uri, request, timeout]
      response(202, success_response(1))
    end
    sdk.info("hello")
    uri, request, timeout = captured
    assert_equal "/tenant/prefix/api/v2/logs", uri.path
    assert_equal "Bearer test-secret", request["Authorization"]
    assert_equal "application/json", request["Content-Type"]
    assert_equal "logged-sdk-ruby", request["X-Logged-SDK"]
    assert_match(/\Arb_[0-9a-f]{32}\z/, request["Idempotency-Key"])
    assert_equal 1.5, timeout
    event = JSON.parse(request.body).fetch("events").first
    assert_match(/\Aevt_[0-9a-f]{32}\z/, event.fetch("eventId"))
    assert_match(/\A\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\z/, event.fetch("timestamp"))
    assert_equal "production", event.fetch("environment")
    assert_equal "server", event.fetch("source")
    sdk.close
  end

  def test_retries_network_and_retryable_status_with_stable_request
    attempts = []
    sleeps = []
    sdk = LoggedSDK::Client.new(
      api_key: "test-secret",
      flush_interval: 0,
      retry_base_delay: 0.1,
      request_sender: lambda do |uri, request, timeout|
        attempts << [uri.to_s, request.body.dup, request["Idempotency-Key"], timeout]
        raise IOError, "network down" if attempts.length == 1
        response(503, { "success" => false, "error" => { "code" => "BUSY", "message" => "busy" } }, { "Retry-After" => "2" }) if attempts.length == 2
        response(202, success_response(1))
      end,
      sleeper: ->(duration) { sleeps << duration }
    )
    sdk.log_event("level" => "info", "message" => "retry")
    sdk.flush
    assert_equal 3, attempts.length
    assert_equal attempts.first[1..2], attempts[1][1..2]
    assert_equal attempts.first[1..2], attempts[2][1..2]
    assert_equal [0.1, 2.0], sleeps
    sdk.close
  end

  def test_does_not_retry_permanent_errors_or_follow_redirects
    calls = 0
    sdk = client(max_retries: 3) do |_uri, _request, _timeout|
      calls += 1
      response(302, { "success" => false, "error" => { "code" => "REDIRECT", "message" => "redirect" } })
    end
    sdk.log_event("level" => "info", "message" => "redirect")
    error = assert_raises(LoggedSDK::ApiError) { sdk.flush }
    assert_equal 302, error.status
    assert_equal "REDIRECT", error.code
    assert_equal 1, calls
    assert_equal 0, sdk.buffered_count
    sdk.close
  end

  def test_batches_and_raises_explicit_partial_rejection
    captured = nil
    rejection = { "index" => 1, "error" => { "code" => "INVALID_LOG_LEVEL", "message" => "bad", "requestId" => "req_test" } }
    sdk = client(batch_size: 2) do |_uri, request, _timeout|
      captured = JSON.parse(request.body)
      response(202, success_response(2, rejected: [rejection]))
    end
    sdk.info("first")
    error = assert_raises(LoggedSDK::PartialBatchError) { sdk.info("second") }
    assert_equal 2, captured.fetch("events").length
    assert_equal [rejection], error.rejected_events
    assert_equal 0, sdk.buffered_count
    sdk.close
  end

  def test_malformed_rejection_details_do_not_acknowledge_batch
    rejection = { "index" => 1, "error" => { "code" => "INVALID_LOG_LEVEL", "message" => "invalid" } }
    sdk = client do |_uri, _request, _timeout|
      response(202, success_response(1, rejected: [rejection]))
    end
    sdk.info("retain on malformed response")
    assert_raises(LoggedSDK::ProtocolError) { sdk.flush }
    assert_equal 1, sdk.buffered_count
  end

  def test_queue_is_bounded_and_manual_flush_clears_it
    sdk = client(max_queue_size: 1) { |_uri, _request, _timeout| response(202, success_response(1)) }
    sdk.info("first")
    error = assert_raises(LoggedSDK::QueueFullError) { sdk.info("second") }
    assert_match(/queue is full/, error.message)
    assert_equal 1, sdk.buffered_count
    sdk.flush
    assert_equal 0, sdk.buffered_count
    sdk.close
  end

  def test_timed_flush_and_close_lifecycle
    calls = 0
    sdk = LoggedSDK::Client.new(
      api_key: "test-secret",
      flush_interval: 0.02,
      request_sender: ->(_uri, _request, _timeout) { calls += 1; response(202, success_response(1)) }
    )
    sdk.info("timed")
    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 1
    sleep(0.005) while calls.zero? && Process.clock_gettime(Process::CLOCK_MONOTONIC) < deadline
    assert_equal 1, calls
    sdk.info("close flush")
    sdk.close
    assert_equal 2, calls
    assert_nil sdk.close
    assert_raises(LoggedSDK::ClientClosedError) { sdk.info("after close") }
  end

  def test_failed_close_retains_events_and_timer_recovers
    calls = 0
    sdk = LoggedSDK::Client.new(
      api_key: "test-secret",
      flush_interval: 0.02,
      max_retries: 0,
      request_sender: lambda do |_uri, _request, _timeout|
        calls += 1
        raise IOError, "temporary failure" if calls == 1
        response(202, success_response(1))
      end,
      sleeper: ->(_duration) {}
    )
    sdk.info("retry after close error")
    error = assert_raises(LoggedSDK::DeliveryError) { sdk.close }
    refute_includes error.message, "test-secret"
    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 1
    sleep(0.005) while sdk.buffered_count.positive? && Process.clock_gettime(Process::CLOCK_MONOTONIC) < deadline
    assert_equal 0, sdk.buffered_count
    assert_equal 2, calls
    sdk.close
  end

  def test_redacts_sensitive_keys_token_strings_and_configured_api_key
    captured = nil
    sdk = client(batch_size: 1) do |_uri, request, _timeout|
      captured = request.body
      response(202, success_response(1))
    end
    sdk.log_event(
      "level" => "info",
      "message" => "Authorization: Bearer abcdefgh and test-secret token=another-secret",
      "metadata" => { "api_key" => "test-secret", "safe" => "password=hunter2" }
    )
    assert_includes captured, "[REDACTED]"
    refute_includes captured, "test-secret"
    refute_includes captured, "abcdefgh"
    refute_includes captured, "another-secret"
    refute_includes captured, "hunter2"
    sdk.close
  end

  def test_exception_capture_includes_class_and_backtrace
    captured = nil
    sdk = client(batch_size: 1) do |_uri, request, _timeout|
      captured = JSON.parse(request.body).fetch("events").first
      response(202, success_response(1))
    end
    error = RuntimeError.new("failure")
    error.set_backtrace(["app.rb:10:in `work'"])
    sdk.capture_exception(error)
    assert_equal "RuntimeError", captured.dig("exception", "name")
    assert_includes captured.dig("exception", "stack"), "app.rb:10"
    sdk.close
  end

  def test_utf8_field_limits_and_configured_batch_body_limit
    error = assert_raises(LoggedSDK::ValidationError) do
      LoggedSDK::EventContract.normalize(
        { "level" => "info", "message" => "😀" * 2_561 },
        environment: nil,
        api_key: "test-secret"
      )
    end
    assert_equal "FIELD_TOO_LARGE", error.code

    sdk = client(max_batch_bytes: 10) { |_uri, _request, _timeout| flunk "oversized event must not be sent" }
    error = assert_raises(LoggedSDK::ValidationError) { sdk.info("too big") }
    assert_equal "REQUEST_TOO_LARGE", error.code
    assert_equal 0, sdk.buffered_count
    sdk.close
  end

  def test_batch_and_request_configuration_respects_protocol_maxima
    assert_raises(ArgumentError) { LoggedSDK::Client.new(api_key: "key", batch_size: 101, flush_interval: 0) }
    assert_raises(ArgumentError) { LoggedSDK::Client.new(api_key: "key", max_batch_bytes: 262_145, flush_interval: 0) }
  end
end
