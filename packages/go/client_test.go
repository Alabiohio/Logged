package logged

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func testConfig(apiKey string) Config {
	return Config{
		APIKey:        apiKey,
		FlushInterval: time.Hour,
		RetryBase:     time.Millisecond,
		RetryMax:      5 * time.Millisecond,
	}
}

func fixture(t *testing.T, name string) map[string]any {
	t.Helper()
	path := filepath.Join("..", "..", "conformance", "v2", filepath.FromSlash(name))
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var result map[string]any
	if err := json.Unmarshal(content, &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func fixtureEvent(t *testing.T, event map[string]any) Event {
	t.Helper()
	encoded, err := json.Marshal(event)
	if err != nil {
		t.Fatal(err)
	}
	var result Event
	if err := json.Unmarshal(encoded, &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func TestSharedV2Fixtures(t *testing.T) {
	now := time.Date(2026, 12, 26, 18, 0, 0, 0, time.UTC)

	single := fixture(t, "valid/single-event.json")
	normalized, err := normalizeEvent(fixtureEvent(t, single), "", now)
	if err != nil {
		t.Fatalf("valid single-event fixture rejected: %v", err)
	}
	if normalized["eventId"] != "evt_checkout_01" || normalized["timestamp"] != "2026-12-26T17:00:00.000Z" {
		t.Fatalf("fixture fields not normalized: %#v", normalized)
	}

	batch := fixture(t, "valid/batch.json")
	events, ok := batch["events"].([]any)
	if !ok {
		t.Fatal("valid batch fixture has no events array")
	}
	for _, rawEvent := range events {
		values, ok := rawEvent.(map[string]any)
		if !ok {
			t.Fatalf("batch fixture event is not an object: %#v", rawEvent)
		}
		if _, err := normalizeEvent(fixtureEvent(t, values), "", now); err != nil {
			t.Fatalf("valid batch fixture event rejected: %v", err)
		}
	}

	partial := fixture(t, "invalid/partial-batch.json")
	partialEvents, ok := partial["events"].([]any)
	if !ok || len(partialEvents) != 2 {
		t.Fatal("partial batch fixture has unexpected shape")
	}
	validPartial, ok := partialEvents[0].(map[string]any)
	if !ok {
		t.Fatal("first partial batch event is not an object")
	}
	if _, err := normalizeEvent(fixtureEvent(t, validPartial), "", now); err != nil {
		t.Fatalf("valid event in partial batch rejected: %v", err)
	}
	invalidPartial, ok := partialEvents[1].(map[string]any)
	if !ok {
		t.Fatal("second partial batch event is not an object")
	}
	_, err = normalizeEvent(fixtureEvent(t, invalidPartial), "", now)
	var validationErr *ValidationError
	if !errors.As(err, &validationErr) || validationErr.Code != "INVALID_LOG_LEVEL" {
		t.Fatalf("invalid level fixture returned %v", err)
	}

	invalidTimestamp := fixtureEvent(t, fixture(t, "invalid/invalid-timestamp.json"))
	_, err = normalizeEvent(invalidTimestamp, "", now)
	if !errors.As(err, &validationErr) || validationErr.Code != "INVALID_TIMESTAMP" {
		t.Fatalf("invalid timestamp fixture returned %v", err)
	}
}

func TestBatchDeliveryHeadersAndCustomBaseURL(t *testing.T) {
	var requestCount atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		requestCount.Add(1)
		if request.URL.Path != "/prefix/api/v2/logs" {
			t.Errorf("unexpected endpoint path: %s", request.URL.Path)
		}
		if got := request.Header.Get("Authorization"); got != "Bearer test-key" {
			t.Errorf("unexpected authorization header: %q", got)
		}
		if request.Header.Get("Idempotency-Key") == "" {
			t.Error("missing idempotency key")
		}
		if request.Header.Get("X-Logged-SDK") != "logged-sdk-go" || request.Header.Get("X-Logged-SDK-Version") != Version {
			t.Error("missing Go SDK identification headers")
		}
		var payload struct {
			Events []map[string]any `json:"events"`
		}
		if err := json.NewDecoder(request.Body).Decode(&payload); err != nil {
			t.Errorf("decode request: %v", err)
		}
		if len(payload.Events) != 2 {
			t.Errorf("expected 2 events, got %d", len(payload.Events))
		} else if payload.Events[0]["traceId"] != "trace-1" {
			t.Errorf("event fields were not serialized: %#v", payload.Events[0])
		}
		writer.Header().Set("Content-Type", "application/json")
		writer.WriteHeader(http.StatusAccepted)
		fmt.Fprint(writer, `{"success":true,"accepted":2,"queued":2,"rejected":0,"rejectedEvents":[]}`)
	}))
	defer server.Close()

	config := testConfig("test-key")
	config.BaseURL = server.URL + "/prefix/"
	config.BatchSize = 2
	client, err := NewClient(config)
	if err != nil {
		t.Fatal(err)
	}
	if err := client.Info("started", map[string]any{"traceId": "trace-1"}); err != nil {
		t.Fatal(err)
	}
	if err := client.Info("finished", nil); err != nil {
		t.Fatal(err)
	}
	if requestCount.Load() != 1 || client.BufferedCount() != 0 {
		t.Fatalf("request count=%d, buffered=%d", requestCount.Load(), client.BufferedCount())
	}
	if err := client.Close(); err != nil {
		t.Fatal(err)
	}
	if err := client.Info("after close", nil); !errors.Is(err, ErrClientClosed) {
		t.Fatalf("expected ErrClientClosed, got %v", err)
	}
}

func TestRetryReusesIdempotencyKey(t *testing.T) {
	var requestCount atomic.Int32
	var firstKey string
	var firstKeyMu sync.Mutex
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		count := requestCount.Add(1)
		currentKey := request.Header.Get("Idempotency-Key")
		if count == 1 {
			firstKeyMu.Lock()
			firstKey = currentKey
			firstKeyMu.Unlock()
			writer.Header().Set("Retry-After", "0")
			writer.WriteHeader(http.StatusServiceUnavailable)
			fmt.Fprint(writer, `{"error":{"code":"UNAVAILABLE","message":"retry"}}`)
			return
		}
		firstKeyMu.Lock()
		expectedKey := firstKey
		firstKeyMu.Unlock()
		if currentKey != expectedKey {
			t.Errorf("retry changed idempotency key: %q != %q", currentKey, expectedKey)
		}
		writer.WriteHeader(http.StatusAccepted)
		fmt.Fprint(writer, `{"success":true,"accepted":1,"queued":1,"rejected":0,"rejectedEvents":[]}`)
	}))
	defer server.Close()

	config := testConfig("test-key")
	config.BaseURL = server.URL
	config.MaxRetries = 1
	client, err := NewClient(config)
	if err != nil {
		t.Fatal(err)
	}
	if err := client.Info("retry me", nil); err != nil {
		t.Fatal(err)
	}
	if err := client.Flush(); err != nil {
		t.Fatal(err)
	}
	if requestCount.Load() != 2 || client.BufferedCount() != 0 {
		t.Fatalf("request count=%d, buffered=%d", requestCount.Load(), client.BufferedCount())
	}
	if err := client.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestPermanentAPIErrorReportsDroppedBatch(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusUnauthorized)
		fmt.Fprint(writer, `{"error":{"code":"UNAUTHORIZED","message":"invalid key"}}`)
	}))
	defer server.Close()

	config := testConfig("test-key")
	config.BaseURL = server.URL
	client, err := NewClient(config)
	if err != nil {
		t.Fatal(err)
	}
	if err := client.Info("do not retry", nil); err != nil {
		t.Fatal(err)
	}
	err = client.Flush()
	var apiError *APIError
	if !errors.As(err, &apiError) || apiError.Status != http.StatusUnauthorized || len(apiError.DroppedEvents) != 1 {
		t.Fatalf("unexpected permanent error: %#v", err)
	}
	if client.BufferedCount() != 0 {
		t.Fatalf("permanent failure left %d events buffered", client.BufferedCount())
	}
	if err := client.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestQueueFullDoesNotDropBufferedEvents(t *testing.T) {
	config := testConfig("test-key")
	config.BatchSize = 2
	config.MaxQueueSize = 1
	client, err := NewClient(config)
	if err != nil {
		t.Fatal(err)
	}
	if err := client.Info("kept", nil); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		client.mu.Lock()
		client.stopTimerLocked()
		client.closed = true
		client.mu.Unlock()
	})
	if err := client.Info("not queued", nil); !errors.Is(err, ErrQueueFull) {
		t.Fatalf("expected ErrQueueFull, got %v", err)
	}
	if client.BufferedCount() != 1 {
		t.Fatalf("buffered count = %d, want 1", client.BufferedCount())
	}
}

func TestPartialRejectionIsReportedAfterAcknowledgment(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusAccepted)
		fmt.Fprint(writer, `{"success":true,"accepted":1,"queued":1,"rejected":1,"rejectedEvents":[{"index":1,"error":{"code":"INVALID_LOG_LEVEL","message":"invalid"}}]}`)
	}))
	defer server.Close()

	config := testConfig("test-key")
	config.BaseURL = server.URL
	config.BatchSize = 2
	client, err := NewClient(config)
	if err != nil {
		t.Fatal(err)
	}
	if err := client.Info("accepted", nil); err != nil {
		t.Fatal(err)
	}
	err = client.Info("valid locally but rejected by server", nil)
	var partialErr *PartialBatchError
	if !errors.As(err, &partialErr) || len(partialErr.RejectedEvents) != 1 {
		t.Fatalf("expected partial rejection, got %v", err)
	}
	if client.BufferedCount() != 0 {
		t.Fatalf("partial rejection left %d events buffered", client.BufferedCount())
	}
	if err := client.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestEventValidationAndSecretRedaction(t *testing.T) {
	config := testConfig("test-key")
	client, err := NewClient(config)
	if err != nil {
		t.Fatal(err)
	}
	normalized, err := normalizeEvent(Event{
		Level:   "error",
		Message: "access_token=secret-value",
		Metadata: map[string]any{
			"nested": map[string]any{"password": "do-not-send"},
		},
	}, "production", time.Date(2026, 12, 26, 18, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	if normalized["message"] != "access_token=[REDACTED]" {
		t.Fatalf("message was not redacted: %v", normalized["message"])
	}
	metadata := normalized["metadata"].(map[string]any)
	nested := metadata["nested"].(map[string]any)
	if nested["password"] != "[REDACTED]" {
		t.Fatalf("secret metadata was not redacted: %#v", nested)
	}
	if normalized["environment"] != "production" {
		t.Fatalf("environment missing: %#v", normalized["environment"])
	}
	_, err = normalizeEvent(Event{
		Level:   "info",
		Message: "invalid extra event ID",
		Extra:   map[string]any{"eventId": 123},
	}, "", time.Now())
	var validationErr *ValidationError
	if !errors.As(err, &validationErr) || validationErr.Code != "INVALID_EVENT_ID" {
		t.Fatalf("invalid extra event ID returned %v", err)
	}
	_, err = normalizeEvent(Event{
		Level:   "info",
		Message: strings.Repeat("😀", 2561),
	}, "", time.Now())
	if !errors.As(err, &validationErr) || validationErr.Code != "FIELD_TOO_LARGE" {
		t.Fatalf("oversized UTF-8 message returned %v", err)
	}
	if err := client.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestCaptureExceptionIncludesStackTrace(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		var payload struct {
			Events []map[string]any `json:"events"`
		}
		if err := json.NewDecoder(request.Body).Decode(&payload); err != nil {
			t.Errorf("decode request: %v", err)
		}
		if len(payload.Events) != 1 {
			t.Errorf("expected one exception event, got %d", len(payload.Events))
		} else {
			if payload.Events[0]["level"] != "error" {
				t.Errorf("unexpected exception level: %v", payload.Events[0]["level"])
			}
			if !strings.Contains(payload.Events[0]["stack"].(string), "CaptureException") {
				t.Error("captured stack does not include the SDK capture call")
			}
			exception, ok := payload.Events[0]["exception"].(map[string]any)
			if !ok || exception["message"] != "payment failed" {
				t.Errorf("exception data missing: %#v", payload.Events[0]["exception"])
			}
		}
		writer.WriteHeader(http.StatusAccepted)
		fmt.Fprint(writer, `{"success":true,"accepted":1,"queued":1,"rejected":0,"rejectedEvents":[]}`)
	}))
	defer server.Close()

	config := testConfig("test-key")
	config.BaseURL = server.URL
	client, err := NewClient(config)
	if err != nil {
		t.Fatal(err)
	}
	if err := client.CaptureException(errors.New("payment failed"), nil); err != nil {
		t.Fatal(err)
	}
	if err := client.Flush(); err != nil {
		t.Fatal(err)
	}
	if err := client.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestBatchSplitsAtConfiguredByteLimit(t *testing.T) {
	var requestCount atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		requestCount.Add(1)
		var payload struct {
			Events []map[string]any `json:"events"`
		}
		if err := json.NewDecoder(request.Body).Decode(&payload); err != nil {
			t.Errorf("decode request: %v", err)
		}
		if len(payload.Events) != 1 {
			t.Errorf("expected one event in each batch, got %d", len(payload.Events))
		}
		writer.WriteHeader(http.StatusAccepted)
		fmt.Fprint(writer, `{"success":true,"accepted":1,"queued":1,"rejected":0,"rejectedEvents":[]}`)
	}))
	defer server.Close()

	config := testConfig("test-key")
	config.BaseURL = server.URL
	config.MaxBatchBytes = 300
	client, err := NewClient(config)
	if err != nil {
		t.Fatal(err)
	}
	if err := client.Info(strings.Repeat("a", 100), nil); err != nil {
		t.Fatal(err)
	}
	if err := client.Info(strings.Repeat("b", 100), nil); err != nil {
		t.Fatal(err)
	}
	if requestCount.Load() != 2 {
		t.Fatalf("request count=%d, want 2", requestCount.Load())
	}
	if err := client.Close(); err != nil {
		t.Fatal(err)
	}
}
