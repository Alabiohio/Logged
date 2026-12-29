package logged

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"math/rand"
	"net/http"
	"net/url"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"time"
)

const defaultBaseURL = "https://logged.oheo.site"

var retryableStatuses = map[int]struct{}{
	http.StatusRequestTimeout: {}, 425: {}, http.StatusTooManyRequests: {},
	http.StatusInternalServerError: {}, http.StatusBadGateway: {},
	http.StatusServiceUnavailable: {}, http.StatusGatewayTimeout: {},
}

type Config struct {
	APIKey           string
	BaseURL          string
	Environment      string
	Timeout          time.Duration
	BatchSize        int
	MaxBatchBytes    int
	MaxQueueSize     int
	FlushInterval    time.Duration
	DisableAutoFlush bool
	MaxRetries       int
	DisableRetries   bool
	RetryBase        time.Duration
	RetryMax         time.Duration
	OnError          func(error)
}

type responseEnvelope struct {
	Success        bool            `json:"success"`
	Accepted       *int            `json:"accepted"`
	Queued         *int            `json:"queued"`
	Rejected       *int            `json:"rejected"`
	RejectedEvents []RejectedEvent `json:"rejectedEvents"`
	Error          struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

type pendingBatch struct {
	body          []byte
	idempotencyID string
	eventCount    int
}

// Client sends v2 events using the standard library only.
type Client struct {
	mu       sync.Mutex
	flushMu  sync.Mutex
	config   Config
	endpoint string
	http     *http.Client
	queue    []map[string]any
	pending  *pendingBatch
	timer    *time.Timer
	closing  bool
	closed   bool
}

func NewClient(config Config) (*Client, error) {
	if strings.TrimSpace(config.APIKey) == "" {
		return nil, errors.New("APIKey must not be empty")
	}
	if strings.ContainsAny(config.APIKey, "\r\n") {
		return nil, errors.New("APIKey must not contain line breaks")
	}
	if config.MaxRetries < 0 || config.MaxRetries > 10 {
		return nil, errors.New("MaxRetries must be between 0 and 10")
	}
	if config.Environment != "" {
		if _, ok := validEnvironments[config.Environment]; !ok {
			return nil, errors.New("Environment must be development, staging, or production")
		}
	}
	if config.BaseURL == "" {
		config.BaseURL = defaultBaseURL
	}
	baseURL, err := url.Parse(config.BaseURL)
	if err != nil || (baseURL.Scheme != "http" && baseURL.Scheme != "https") || baseURL.Host == "" ||
		baseURL.User != nil || baseURL.RawQuery != "" || baseURL.Fragment != "" {
		return nil, errors.New("BaseURL must be an absolute HTTP or HTTPS URL without credentials, query, or fragment")
	}
	baseURL.Path = strings.TrimRight(baseURL.Path, "/") + "/api/v2/logs"
	baseURL.RawPath = ""
	if config.Timeout == 0 {
		config.Timeout = 10 * time.Second
	}
	if config.BatchSize == 0 {
		config.BatchSize = maxEventsPerRequest
	}
	if config.MaxBatchBytes == 0 {
		config.MaxBatchBytes = maxRequestBytes
	}
	if config.MaxQueueSize == 0 {
		config.MaxQueueSize = 1000
	}
	if config.FlushInterval == 0 && !config.DisableAutoFlush {
		config.FlushInterval = 100 * time.Millisecond
	}
	if config.MaxRetries == 0 && !config.DisableRetries {
		config.MaxRetries = 3
	}
	if config.DisableRetries {
		config.MaxRetries = 0
	}
	if config.RetryBase == 0 {
		config.RetryBase = 250 * time.Millisecond
	}
	if config.RetryMax == 0 {
		config.RetryMax = 5 * time.Second
	}
	if config.Timeout <= 0 || config.BatchSize < 1 || config.BatchSize > maxEventsPerRequest ||
		config.MaxBatchBytes < 1 || config.MaxBatchBytes > maxRequestBytes || config.MaxQueueSize < 1 ||
		config.FlushInterval < 0 ||
		config.RetryBase < 0 || config.RetryMax < 0 {
		return nil, errors.New("client configuration contains an out-of-range value")
	}
	httpClient := &http.Client{
		Timeout: config.Timeout,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	return &Client{
		config:   config,
		endpoint: baseURL.String(),
		http:     httpClient,
	}, nil
}

// LogEvent validates, redacts, and queues one v2 event. Full batches are sent
// synchronously; partial batches are sent after FlushInterval.
func (c *Client) LogEvent(event Event) error {
	normalized, err := normalizeEvent(event, c.config.Environment, time.Now())
	if err != nil {
		return err
	}
	singleBody, err := serializeBatch([]map[string]any{normalized})
	if err != nil {
		return &ValidationError{Code: "INVALID_EVENT", Message: "event cannot be encoded as JSON"}
	}
	c.mu.Lock()
	if c.closed || c.closing {
		c.mu.Unlock()
		return ErrClientClosed
	}
	if len(singleBody) > c.config.MaxBatchBytes {
		c.mu.Unlock()
		return &ValidationError{Code: "REQUEST_TOO_LARGE", Message: fmt.Sprintf("event exceeds the %d byte batch request limit", c.config.MaxBatchBytes)}
	}
	if len(c.queue) >= c.config.MaxQueueSize {
		c.mu.Unlock()
		return ErrQueueFull
	}
	c.queue = append(c.queue, normalized)
	flushNow := c.shouldFlushLocked()
	if flushNow {
		c.stopTimerLocked()
	} else {
		c.scheduleTimerLocked()
	}
	c.mu.Unlock()
	if flushNow {
		return c.Flush()
	}
	return nil
}

func (c *Client) Log(level, message string, fields map[string]any) error {
	return c.logLevel(level, message, fields)
}

func (c *Client) Debug(message string, fields map[string]any) error {
	return c.logLevel("debug", message, fields)
}

func (c *Client) Info(message string, fields map[string]any) error {
	return c.logLevel("info", message, fields)
}

func (c *Client) Success(message string, fields map[string]any) error {
	return c.logLevel("success", message, fields)
}

func (c *Client) Warn(message string, fields map[string]any) error {
	return c.logLevel("warn", message, fields)
}

func (c *Client) Error(message string, fields map[string]any) error {
	return c.logLevel("error", message, fields)
}

func (c *Client) CaptureException(err error, fields map[string]any) error {
	if err == nil {
		return errors.New("CaptureException requires a non-nil error")
	}
	stack := string(debug.Stack())
	event := Event{
		Level:   "error",
		Message: err.Error(),
		Stack:   stack,
		Exception: map[string]any{
			"name":    fmt.Sprintf("%T", err),
			"message": err.Error(),
			"stack":   stack,
		},
		Extra: fields,
	}
	return c.LogEvent(event)
}

// BufferedCount reports the number of events still awaiting acknowledgment.
func (c *Client) BufferedCount() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.queue)
}

// Flush sends all currently queued events. Retryable delivery failures retain
// the same serialized batch and idempotency key for the next call.
func (c *Client) Flush() error {
	c.mu.Lock()
	if c.closed || c.closing {
		c.mu.Unlock()
		return ErrClientClosed
	}
	c.stopTimerLocked()
	c.mu.Unlock()
	return c.drain(false)
}

// Close flushes queued events before preventing further event submissions.
// If delivery fails, the client stays open and retains retryable batches.
func (c *Client) Close() error {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil
	}
	if c.closing {
		c.mu.Unlock()
		return errors.New("logged client is already closing")
	}
	c.closing = true
	c.stopTimerLocked()
	c.mu.Unlock()

	if err := c.drain(true); err != nil {
		c.mu.Lock()
		c.closing = false
		if len(c.queue) > 0 {
			c.scheduleTimerLocked()
		}
		c.mu.Unlock()
		return err
	}
	c.mu.Lock()
	c.closed = true
	c.closing = false
	c.mu.Unlock()
	return nil
}

func (c *Client) logLevel(level, message string, fields map[string]any) error {
	return c.LogEvent(Event{Level: level, Message: message, Extra: fields})
}

func (c *Client) scheduleTimerLocked() {
	if c.config.DisableAutoFlush || c.config.FlushInterval == 0 || c.timer != nil || len(c.queue) == 0 || c.closed || c.closing {
		return
	}
	c.timer = time.AfterFunc(c.config.FlushInterval, func() {
		err := c.Flush()
		if err != nil && !errors.Is(err, ErrClientClosed) {
			c.reportBackgroundError(err)
		}
	})
}

func (c *Client) stopTimerLocked() {
	if c.timer != nil {
		c.timer.Stop()
		c.timer = nil
	}
}

func (c *Client) reportBackgroundError(err error) {
	if c.config.OnError != nil {
		c.config.OnError(err)
		return
	}
	log.Printf("logged-sdk: background flush failed: %v", err)
}

func (c *Client) shouldFlushLocked() bool {
	if len(c.queue) >= c.config.BatchSize {
		return true
	}
	selected := c.batchEventsLocked()
	if len(selected) == 0 {
		return false
	}
	if len(selected) < len(c.queue) {
		return true
	}
	body, err := serializeBatch(selected)
	return err == nil && len(body) >= c.config.MaxBatchBytes
}

func (c *Client) batchEventsLocked() []map[string]any {
	selected := make([]map[string]any, 0, min(c.config.BatchSize, len(c.queue)))
	for _, event := range c.queue {
		if len(selected) >= c.config.BatchSize {
			break
		}
		candidate := append(append([]map[string]any(nil), selected...), event)
		body, err := serializeBatch(candidate)
		if err != nil || len(body) > c.config.MaxBatchBytes {
			break
		}
		selected = candidate
	}
	return selected
}

func (c *Client) newBatchLocked() (*pendingBatch, error) {
	if len(c.queue) == 0 {
		return nil, nil
	}
	events := c.batchEventsLocked()
	if len(events) == 0 {
		return nil, &ValidationError{Code: "REQUEST_TOO_LARGE", Message: "buffered event cannot fit within the configured request size"}
	}
	body, err := serializeBatch(events)
	if err != nil {
		return nil, &ValidationError{Code: "INVALID_EVENT", Message: "batch cannot be encoded as JSON"}
	}
	idempotencyID, err := randomID("req_")
	if err != nil {
		return nil, &DeliveryError{Message: "could not generate an idempotency key", Cause: err}
	}
	return &pendingBatch{body: body, idempotencyID: idempotencyID, eventCount: len(events)}, nil
}

func (c *Client) drain(allowClosing bool) error {
	c.flushMu.Lock()
	defer c.flushMu.Unlock()

	var allRejected []RejectedEvent
	for {
		c.mu.Lock()
		if c.closed || (c.closing && !allowClosing) {
			c.mu.Unlock()
			return ErrClientClosed
		}
		if len(c.queue) == 0 {
			c.mu.Unlock()
			if len(allRejected) > 0 {
				return &PartialBatchError{RejectedEvents: allRejected}
			}
			return nil
		}
		if c.pending == nil {
			batch, err := c.newBatchLocked()
			if err != nil {
				c.mu.Unlock()
				return err
			}
			c.pending = batch
		}
		batch := c.pending
		c.mu.Unlock()

		response, err := c.sendBatch(batch)
		if err != nil {
			var apiError *APIError
			if errors.As(err, &apiError) && !apiError.Retryable {
				c.mu.Lock()
				apiError.DroppedEvents = cloneEvents(c.queue, batch.eventCount)
				c.acknowledgeLocked(batch.eventCount)
				if !allowClosing && len(c.queue) > 0 {
					c.scheduleTimerLocked()
				}
				c.mu.Unlock()
			}
			return err
		}
		if response.Accepted == nil || response.Queued == nil || response.Rejected == nil ||
			*response.Accepted < 0 || *response.Queued < 0 || *response.Rejected < 0 ||
			*response.Queued > *response.Accepted || *response.Rejected != len(response.RejectedEvents) ||
			*response.Accepted+*response.Rejected != batch.eventCount {
			return &ProtocolError{Message: "event counts do not match the submitted batch"}
		}

		c.mu.Lock()
		c.acknowledgeLocked(batch.eventCount)
		c.mu.Unlock()
		allRejected = append(allRejected, response.RejectedEvents...)
	}
}

func (c *Client) acknowledgeLocked(count int) {
	if count > len(c.queue) {
		count = len(c.queue)
	}
	c.queue = append([]map[string]any(nil), c.queue[count:]...)
	c.pending = nil
}

func cloneEvents(events []map[string]any, count int) []map[string]any {
	if count > len(events) {
		count = len(events)
	}
	result := make([]map[string]any, 0, count)
	for _, event := range events[:count] {
		if clone := cloneEvent(event); clone != nil {
			result = append(result, clone)
		}
	}
	return result
}

func (c *Client) sendBatch(batch *pendingBatch) (responseEnvelope, error) {
	for attempt := 0; attempt <= c.config.MaxRetries; attempt++ {
		request, err := http.NewRequestWithContext(context.Background(), http.MethodPost, c.endpoint, bytes.NewReader(batch.body))
		if err != nil {
			return responseEnvelope{}, &DeliveryError{Message: "could not create ingestion request", Cause: err}
		}
		request.Header.Set("Authorization", "Bearer "+c.config.APIKey)
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("Accept", "application/json")
		request.Header.Set("Idempotency-Key", batch.idempotencyID)
		request.Header.Set("X-Logged-SDK", "logged-sdk-go")
		request.Header.Set("X-Logged-SDK-Version", Version)

		httpResponse, requestErr := c.http.Do(request)
		if requestErr != nil {
			if attempt >= c.config.MaxRetries {
				return responseEnvelope{}, &DeliveryError{
					Message: fmt.Sprintf("unable to deliver batch after %d attempt(s)", attempt+1),
					Cause:   requestErr,
				}
			}
			time.Sleep(c.backoff(attempt, ""))
			continue
		}
		body, readErr := io.ReadAll(io.LimitReader(httpResponse.Body, 1<<20))
		httpResponse.Body.Close()
		if readErr != nil {
			if attempt >= c.config.MaxRetries {
				return responseEnvelope{}, &DeliveryError{Message: "could not read ingestion response", Cause: readErr}
			}
			time.Sleep(c.backoff(attempt, ""))
			continue
		}
		if httpResponse.StatusCode >= 200 && httpResponse.StatusCode < 300 {
			var response responseEnvelope
			if err := json.Unmarshal(body, &response); err != nil || !response.Success {
				return responseEnvelope{}, &ProtocolError{Message: "successful HTTP response is not a valid v2 response"}
			}
			return response, nil
		}
		apiError := parseAPIError(httpResponse.StatusCode, body)
		if _, retryable := retryableStatuses[httpResponse.StatusCode]; !retryable {
			return responseEnvelope{}, apiError
		}
		apiError.Retryable = true
		if attempt >= c.config.MaxRetries {
			return responseEnvelope{}, apiError
		}
		time.Sleep(c.backoff(attempt, httpResponse.Header.Get("Retry-After")))
	}
	return responseEnvelope{}, &DeliveryError{Message: "unable to deliver batch after exhausting retries"}
}

func parseAPIError(status int, body []byte) *APIError {
	var envelope responseEnvelope
	_ = json.Unmarshal(body, &envelope)
	message := envelope.Error.Message
	if message == "" {
		message = fmt.Sprintf("request failed with HTTP %d", status)
	}
	return &APIError{
		Status:    status,
		Code:      envelope.Error.Code,
		Message:   message,
		Retryable: false,
	}
}

func (c *Client) backoff(attempt int, retryAfter string) time.Duration {
	if retryAfter != "" {
		if seconds, err := strconv.ParseFloat(retryAfter, 64); err == nil && !math.IsNaN(seconds) && !math.IsInf(seconds, 0) {
			if seconds <= 0 {
				return 0
			}
			if seconds >= c.config.RetryMax.Seconds() {
				return c.config.RetryMax
			}
			return time.Duration(seconds * float64(time.Second))
		}
		if retryTime, err := http.ParseTime(retryAfter); err == nil {
			delay := time.Until(retryTime)
			if delay < 0 {
				delay = 0
			}
			if delay > c.config.RetryMax {
				return c.config.RetryMax
			}
			return delay
		}
	}
	delay := c.config.RetryBase
	for index := 0; index < attempt && delay < c.config.RetryMax; index++ {
		if delay > c.config.RetryMax/2 {
			delay = c.config.RetryMax
			break
		}
		delay *= 2
	}
	if delay > c.config.RetryMax {
		delay = c.config.RetryMax
	}
	if delay <= 0 {
		return 0
	}
	jitterLimit := delay / 4
	if jitterLimit > 0 {
		jitter := time.Duration(rand.Int63n(int64(jitterLimit) + 1))
		if jitter > c.config.RetryMax-delay {
			return c.config.RetryMax
		}
		delay += jitter
	}
	if delay > c.config.RetryMax {
		return c.config.RetryMax
	}
	return delay
}
