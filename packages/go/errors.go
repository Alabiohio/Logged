package logged

import (
	"errors"
	"fmt"
)

var (
	ErrClientClosed = errors.New("logged client is closed")
	ErrQueueFull    = errors.New("logged event queue is full")
)

type ValidationError struct {
	Field   string
	Code    string
	Message string
}

func (e *ValidationError) Error() string {
	if e.Field == "" {
		return e.Message
	}
	return fmt.Sprintf("field %q: %s", e.Field, e.Message)
}

type APIError struct {
	Status        int
	Code          string
	Message       string
	Retryable     bool
	DroppedEvents []map[string]any
}

func (e *APIError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("Logged API returned HTTP %d (%s): %s", e.Status, e.Code, e.Message)
	}
	return fmt.Sprintf("Logged API returned HTTP %d: %s", e.Status, e.Message)
}

type DeliveryError struct {
	Message string
	Cause   error
}

func (e *DeliveryError) Error() string {
	if e.Cause != nil {
		return fmt.Sprintf("%s: %v", e.Message, e.Cause)
	}
	return e.Message
}

func (e *DeliveryError) Unwrap() error {
	return e.Cause
}

type ProtocolError struct {
	Message string
}

func (e *ProtocolError) Error() string {
	return "invalid response from Logged: " + e.Message
}

type RejectedEvent struct {
	Index int            `json:"index"`
	Error map[string]any `json:"error"`
}

type PartialBatchError struct {
	RejectedEvents []RejectedEvent
}

func (e *PartialBatchError) Error() string {
	return fmt.Sprintf("Logged rejected %d event(s) from a partially accepted batch", len(e.RejectedEvents))
}
