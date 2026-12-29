# Redis Scaling Plan

## Status

Redis is an optional future scaling layer. It is not required for the initial v1 reliability fix or v2 implementation.

The initial Logged ingestion architecture should use PostgreSQL as the durable queue source of truth:

```text
API
  -> validate and authenticate
  -> generate IDs
  -> atomically reserve idempotency and insert an ingestion batch
  -> return 202

Worker
  -> lease ingestion batches
  -> insert accepted log events
  -> acknowledge or retry batches
  -> move poison batches to dead-letter state
```

## Why Redis Might Be Added Later

Redis may become useful when PostgreSQL polling or batch insertion becomes a measured bottleneck:

- Very high ingestion bursts
- A worker throughput requirement that PostgreSQL queue polling cannot satisfy
- Low-latency distributed queue consumption
- Horizontal worker scaling
- A need for separate queue and database backpressure

Redis must not be the only copy of accepted events. PostgreSQL, object storage, or another durable database should retain the queue and idempotency source of truth until persistence is complete.

## Redis Design

Use Redis Streams rather than lists or plain key-value entries.

One Redis message should represent one accepted PostgreSQL ingestion batch. It should contain:

- Batch ID
- Project ID
- User ID
- API-key audit ID
- Idempotency key
- Body hash
- Received timestamp
- Log IDs
- Event IDs
- Accepted event payloads

## Durability Requirements

Before Redis receives production traffic:

- Enable Redis persistence appropriate to the provider.
- Configure `noeviction` or an equivalent policy.
- Use managed replication or failover.
- Monitor replication, disk, memory, persistence, and Redis lag.
- Define a recovery procedure for Redis data loss.
- Keep PostgreSQL ingestion batches until Redis and database processing are both complete.
- Define how duplicate Redis events are reconciled with PostgreSQL.

## Redis Streams Worker

- Use one stream per environment or one shared stream with project partition metadata.
- Use consumer groups for worker scaling.
- Read events as pending/leased entries.
- Acknowledge only after the database transaction succeeds.
- Retry transient database failures with bounded exponential backoff and jitter.
- Send entries to a dead-letter stream after a documented retry count.
- Let a lease expire so another worker can retry a crashed or stalled entry.
- Use conflict-safe database inserts for project-scoped event IDs.
- Count usage only for newly inserted events.

## Atomicity

ID reservation and queue append should be atomic.

For Redis adoption, an ingestion transaction should either:

1. Insert the PostgreSQL ingestion batch and idempotency record, then publish the batch to Redis; or
2. Publish and persist the reservation in one Redis/Lua transaction, with a reconciliation record in PostgreSQL.

The first approach is safer: PostgreSQL remains the source of truth and Redis is an acceleration/enrichment layer.

If PostgreSQL accepts the batch and Redis publication fails, return a retryable server failure or rely on the PostgreSQL worker. Do not report a successful Redis publication or falsely tell the client that an event is a duplicate.

## Migration Trigger

Consider Redis when all of these are true:

- PostgreSQL queue backlog exceeds the target SLA for several sustained periods.
- Database polling or queue-table writes are the measured bottleneck.
- Redis has managed persistence and availability.
- A dedicated worker deployment is already stable.
- Replay and dead-letter recovery are implemented.

Do not add Redis only because of a single traffic spike or queue-table test.

## Migration From PostgreSQL Queue

1. Keep the PostgreSQL ingestion batch as the source of truth.
2. Add Redis publishing after PostgreSQL batch insertion.
3. Publish only accepted batch subsets.
4. Start Redis Stream consumers alongside the PostgreSQL worker.
5. Use feature flags to shift delivery gradually.
6. Keep PostgreSQL workers as a fallback until Redis processing is verified.
7. Run duplicate and crash-recovery conformance tests.
8. Remove the fallback only after sustained delivery reliability and measured throughput meet the target.

## Existing Repository Code

The repository currently contains a Redis adapter. It may be retained for future evaluation, but it is not part of the initial v2 release until this plan is implemented and Redis is promoted from an optional adapter to a durable, replayable subsystem.
