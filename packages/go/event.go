package logged

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	maxEventsPerRequest = 100
	maxRequestBytes     = 256 * 1024
)

var (
	validLevels = map[string]struct{}{
		"log": {}, "debug": {}, "info": {}, "success": {}, "warn": {}, "error": {},
	}
	validEnvironments = map[string]struct{}{
		"development": {}, "staging": {}, "production": {},
	}
	sensitiveKey    = regexp.MustCompile(`(password|passwd|secret|token|apikey|accesstoken|refreshtoken|authorization|bearer|cookie|sessionid|session|jwt|clientsecret|privatekey|credential|auth)`)
	nonAlphanumeric = regexp.MustCompile(`[^a-z0-9]`)
	tokenPatterns   = []*regexp.Regexp{
		regexp.MustCompile(`(?i)(authorization\s*:\s*)(bearer\s*)?([A-Za-z0-9._~+/-]{4,})`),
		regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._~+/-]{4,}`),
		regexp.MustCompile(`(?i)((api[_-]?key|client[_-]?secret|secret|token|access[_-]?token|refresh[_-]?token|session[_-]?id|password|passwd|cookie|jwt|authorization|bearer)[\s:=]+)([A-Za-z0-9._~+/-]+(-[A-Za-z0-9._~+/-]+)*)`),
	}
)

// Event is one v2 event. Extra carries contract extension fields not modeled
// directly by this SDK; it may not override a declared event field.
type Event struct {
	EventID     string         `json:"eventId,omitempty"`
	Level       string         `json:"level"`
	Message     string         `json:"message"`
	Timestamp   string         `json:"timestamp,omitempty"`
	Environment string         `json:"environment,omitempty"`
	Source      string         `json:"source,omitempty"`
	Metadata    map[string]any `json:"metadata,omitempty"`
	Tags        map[string]any `json:"tags,omitempty"`
	Contexts    map[string]any `json:"contexts,omitempty"`
	URL         string         `json:"url,omitempty"`
	Pathname    string         `json:"pathname,omitempty"`
	Stack       string         `json:"stack,omitempty"`
	Release     string         `json:"release,omitempty"`
	ServerName  string         `json:"serverName,omitempty"`
	TraceID     string         `json:"traceId,omitempty"`
	SpanID      string         `json:"spanId,omitempty"`
	Transaction string         `json:"transaction,omitempty"`
	Exception   map[string]any `json:"exception,omitempty"`
	Extra       map[string]any `json:"-"`
}

func normalizeEvent(event Event, environment string, now time.Time) (map[string]any, error) {
	if _, ok := validLevels[event.Level]; !ok {
		return nil, &ValidationError{Field: "level", Code: "INVALID_LOG_LEVEL", Message: "must be one of log, debug, info, success, warn, or error"}
	}
	if event.Message == "" {
		return nil, &ValidationError{Field: "message", Code: "INVALID_MESSAGE", Message: "must be a non-empty string"}
	}
	if !utf8.ValidString(event.Message) || len([]byte(event.Message)) > 10*1024 {
		return nil, &ValidationError{Field: "message", Code: "FIELD_TOO_LARGE", Message: "exceeds the 10 KB UTF-8 limit or contains invalid UTF-8"}
	}
	if event.EventID != "" && (!utf8.ValidString(event.EventID) || len([]byte(event.EventID)) > 128) {
		return nil, &ValidationError{Field: "eventId", Code: "INVALID_EVENT_ID", Message: "must be a valid UTF-8 string of at most 128 bytes"}
	}

	encoded, err := json.Marshal(event)
	if err != nil {
		return nil, &ValidationError{Code: "INVALID_EVENT", Message: "event cannot be encoded as JSON"}
	}
	var normalized map[string]any
	if err := json.Unmarshal(encoded, &normalized); err != nil {
		return nil, &ValidationError{Code: "INVALID_EVENT", Message: "event cannot be normalized as JSON"}
	}
	extraJSON, err := json.Marshal(event.Extra)
	if err != nil {
		return nil, &ValidationError{Code: "INVALID_EVENT", Message: "additional event fields cannot be encoded as JSON"}
	}
	var extraFields map[string]any
	if err := json.Unmarshal(extraJSON, &extraFields); err != nil {
		return nil, &ValidationError{Code: "INVALID_EVENT", Message: "additional event fields cannot be normalized as JSON"}
	}
	for key, value := range extraFields {
		if _, exists := normalized[key]; !exists {
			normalized[key] = value
		}
	}
	redacted, ok := redactValue(normalized).(map[string]any)
	if !ok {
		return nil, &ValidationError{Code: "INVALID_EVENT", Message: "event must be a JSON object"}
	}
	normalized = redacted

	eventIDValue, eventIDExists := normalized["eventId"]
	eventID, eventIDIsString := eventIDValue.(string)
	if eventIDExists && (!eventIDIsString || eventID == "") {
		return nil, &ValidationError{Field: "eventId", Code: "INVALID_EVENT_ID", Message: "must be a non-empty string of at most 128 UTF-8 bytes"}
	}
	if !eventIDExists {
		id, err := randomID("evt_")
		if err != nil {
			return nil, &DeliveryError{Message: "could not generate an event ID", Cause: err}
		}
		eventID = id
	}
	if !utf8.ValidString(eventID) || len([]byte(eventID)) > 128 {
		return nil, &ValidationError{Field: "eventId", Code: "INVALID_EVENT_ID", Message: "must be a non-empty string of at most 128 UTF-8 bytes"}
	}
	normalized["eventId"] = eventID

	timestamp, timestampExists := normalized["timestamp"]
	if !timestampExists {
		timestamp = now.UTC().Format("2006-01-02T15:04:05.000Z")
	} else {
		timestampValue, ok := timestamp.(string)
		if !ok {
			return nil, &ValidationError{Field: "timestamp", Code: "INVALID_TIMESTAMP", Message: "must be a valid ISO-8601 timestamp"}
		}
		parsed, err := time.Parse(time.RFC3339Nano, timestampValue)
		if err != nil || parsed.After(now.Add(5*time.Minute)) {
			return nil, &ValidationError{Field: "timestamp", Code: "INVALID_TIMESTAMP", Message: "must be a valid ISO-8601 timestamp no more than 5 minutes in the future"}
		}
		timestamp = parsed.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	normalized["timestamp"] = timestamp

	eventEnvironment, environmentExists := normalized["environment"]
	if !environmentExists || eventEnvironment == nil {
		if environment != "" {
			eventEnvironment = environment
			environmentExists = true
		}
	}
	if environmentExists && eventEnvironment != nil {
		environmentValue, ok := eventEnvironment.(string)
		if !ok {
			return nil, &ValidationError{Field: "environment", Code: "INVALID_ENVIRONMENT", Message: "must be development, staging, or production"}
		}
		if _, ok := validEnvironments[environmentValue]; !ok {
			return nil, &ValidationError{Field: "environment", Code: "INVALID_ENVIRONMENT", Message: "must be development, staging, or production"}
		}
		normalized["environment"] = environmentValue
	}
	if source, exists := normalized["source"]; !exists || source == nil {
		normalized["source"] = "server"
	}

	stringLimits := map[string]int{
		"source": 64, "url": 2048, "pathname": 2048, "stack": 51200,
		"release": 256, "serverName": 256, "traceId": 256, "spanId": 256,
		"transaction": 256,
	}
	for field, limit := range stringLimits {
		value, exists := normalized[field]
		if !exists || value == nil {
			continue
		}
		text, ok := value.(string)
		if !ok {
			return nil, &ValidationError{Field: field, Code: "INVALID_FIELD", Message: "must be a string"}
		}
		if !utf8.ValidString(text) || len([]byte(text)) > limit {
			return nil, &ValidationError{Field: field, Code: "FIELD_TOO_LARGE", Message: fmt.Sprintf("exceeds the %d byte UTF-8 limit", limit)}
		}
	}

	objectLimits := map[string]int{
		"metadata": 51200, "tags": 16384, "contexts": 16384, "exception": 51200,
	}
	for field, limit := range objectLimits {
		value, exists := normalized[field]
		if !exists || value == nil {
			continue
		}
		if _, ok := value.(map[string]any); !ok {
			return nil, &ValidationError{Field: field, Code: "INVALID_FIELD", Message: "must be a JSON object"}
		}
		fieldJSON, err := json.Marshal(value)
		if err != nil {
			return nil, &ValidationError{Field: field, Code: "INVALID_FIELD", Message: "must be serializable as JSON"}
		}
		if len(fieldJSON) > limit {
			return nil, &ValidationError{Field: field, Code: "FIELD_TOO_LARGE", Message: fmt.Sprintf("exceeds the %d byte serialized UTF-8 limit", limit)}
		}
	}
	if _, err := json.Marshal(normalized); err != nil {
		return nil, &ValidationError{Code: "INVALID_EVENT", Message: "event cannot be encoded as JSON"}
	}
	return normalized, nil
}

func serializeBatch(events []map[string]any) ([]byte, error) {
	return json.Marshal(struct {
		Events []map[string]any `json:"events"`
	}{Events: events})
}

func randomID(prefix string) (string, error) {
	var bytes [16]byte
	if _, err := rand.Read(bytes[:]); err != nil {
		return "", err
	}
	return prefix + hex.EncodeToString(bytes[:]), nil
}

func redactValue(value any) any {
	switch typed := value.(type) {
	case string:
		result := typed
		result = tokenPatterns[0].ReplaceAllString(result, "$1[REDACTED]")
		result = tokenPatterns[1].ReplaceAllString(result, "[REDACTED]")
		return tokenPatterns[2].ReplaceAllString(result, "$1[REDACTED]")
	case []any:
		for index := range typed {
			typed[index] = redactValue(typed[index])
		}
		return typed
	case map[string]any:
		for key, nested := range typed {
			normalizedKey := nonAlphanumeric.ReplaceAllString(strings.ToLower(key), "")
			if sensitiveKey.MatchString(normalizedKey) {
				typed[key] = "[REDACTED]"
			} else {
				typed[key] = redactValue(nested)
			}
		}
		return typed
	default:
		return value
	}
}

func cloneEvent(event map[string]any) map[string]any {
	encoded, err := json.Marshal(event)
	if err != nil {
		return nil
	}
	var cloned map[string]any
	decoder := json.NewDecoder(bytes.NewReader(encoded))
	decoder.UseNumber()
	if err := decoder.Decode(&cloned); err != nil {
		return nil
	}
	return cloned
}
