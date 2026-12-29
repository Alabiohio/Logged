# V2 REST conformance fixtures

These fixtures describe requests sent as UTF-8 JSON to `POST /api/v2/logs`.
`valid/` contains accepted single and batch envelopes. `invalid/partial-batch.json`
demonstrates per-event rejection while valid events are accepted; an all-invalid
batch returns 400. `invalid/invalid-timestamp.json` is rejected as a single event.

The runtime acceptance rules (serialized UTF-8 limits, the five-minute future
timestamp bound, idempotency, rate limits, and database behavior) are also tested
by the v2 conformance tests because static JSON Schema cannot express them.
