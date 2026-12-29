import assert from "node:assert/strict";
import test from "node:test";
import type { DequeueResult, LogQueueAdapter, LogQueueItem } from "@/lib/queue/types";
import type { WorkerOptions } from "./ingestion-worker";

async function createWorker(options: WorkerOptions) {
    process.env.DATABASE_URL ??= "postgresql://test:test@localhost/test";
    const { IngestionWorker } = await import("./ingestion-worker");
    return new IngestionWorker(options);
}

function queueItem(id = "log_duplicate"): LogQueueItem {
    return {
        id,
        log: {
            projectId: "project_1",
            level: "info",
            message: "duplicate delivery",
            metadata: null,
            environment: "production",
            source: "server",
            url: null,
            pathname: null,
            userAgent: null,
            ipAddress: null,
            stack: null,
            timestamp: null,
        },
        userId: "user_1",
        receivedAt: Date.now(),
    };
}

test("worker does not acknowledge when database processing throws", async () => {
    let acknowledged = false;
    let nacked = false;
    const queue: LogQueueAdapter = {
        enqueueBatch: async () => ({ success: true, queuedCount: 1, jobId: "job_1" }),
        dequeueBatch: async (): Promise<DequeueResult> => ({
            items: [queueItem()],
            ackHandle: "ack_test",
        }),
        ack: async () => { acknowledged = true; },
        nack: async () => { nacked = true; },
        length: async () => 1,
    };

    const worker = await createWorker({
        queue,
        ingest: async () => { throw new Error("worker crashed"); },
    });

    await assert.rejects(() => worker.processBatch(), /worker crashed/);
    assert.equal(acknowledged, false);
    assert.equal(nacked, true);
});

test("worker nacks failed inserts and acknowledges successful inserts", async () => {
    let acknowledged = false;
    let nacked = false;
    const queue: LogQueueAdapter = {
        enqueueBatch: async () => ({ success: true, queuedCount: 1, jobId: "job_1" }),
        dequeueBatch: async (): Promise<DequeueResult> => ({
            items: [queueItem()],
            ackHandle: "ack_test",
        }),
        ack: async () => { acknowledged = true; },
        nack: async () => { nacked = true; },
        length: async () => 0,
    };

    const worker = await createWorker({
        queue,
        ingest: async () => ({ totalProcessed: 1, inserted: 0, failed: 1 }),
    });

    await worker.processBatch();
    assert.equal(acknowledged, false);
    assert.equal(nacked, true);
});

test("worker acknowledges duplicate delivery when no insert failed", async () => {
    let acknowledged = false;
    const queue: LogQueueAdapter = {
        enqueueBatch: async () => ({ success: true, queuedCount: 1, jobId: "job_1" }),
        dequeueBatch: async (): Promise<DequeueResult> => ({
            items: [queueItem()],
            ackHandle: "ack_test",
        }),
        ack: async () => { acknowledged = true; },
        nack: async () => {},
        length: async () => 0,
    };

    const worker = await createWorker({
        queue,
        ingest: async () => ({ totalProcessed: 1, inserted: 0, failed: 0 }),
    });

    await worker.processBatch();
    assert.equal(acknowledged, true);
});
