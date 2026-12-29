import { logQueue } from "@/lib/queue";
import { bulkIngestLogs, type BulkIngestResult } from "@/lib/logs/bulk-ingest";
import type { LogQueueAdapter, LogQueueItem } from "@/lib/queue/types";

export interface WorkerOptions {
    batchSize?: number;
    pollIntervalMs?: number;
    queue?: LogQueueAdapter;
    ingest?: (items: LogQueueItem[]) => Promise<BulkIngestResult>;
}

/**
 * High-Scale Background Ingestion Worker.
 * Dequeues logs from queue buffer in batches and executes bulk inserts.
 */
export class IngestionWorker {
    private isRunning = false;
    private batchSize: number;
    private pollIntervalMs: number;
    private queue: LogQueueAdapter;
    private ingest: (items: LogQueueItem[]) => Promise<BulkIngestResult>;

    constructor(options: WorkerOptions = {}) {
        this.batchSize = options.batchSize ?? 2000;
        this.pollIntervalMs = options.pollIntervalMs ?? 100;
        this.queue = options.queue ?? logQueue;
        this.ingest = options.ingest ?? bulkIngestLogs;
    }

    public start() {
        if (this.isRunning) return;
        this.isRunning = true;
        console.log(`[IngestionWorker] Worker started. Batch size: ${this.batchSize}`);
        void this.loop();
    }

    public stop() {
        this.isRunning = false;
        console.log("[IngestionWorker] Worker stopping...");
    }

    private async loop() {
        while (this.isRunning) {
            try {
                await this.processBatch();
                const backlog = await this.queue.length();
                if (backlog > 0) {
                    console.log(`[IngestionWorker] Queue backlog: ${backlog}`);
                }
                if (backlog === 0) {
                    await new Promise((r) => setTimeout(r, this.pollIntervalMs));
                }
            } catch (error) {
                console.error("[IngestionWorker] Error in worker loop:", error);
                await new Promise((r) => setTimeout(r, 1000));
            }
        }
    }

    public async processBatch(): Promise<void> {
        const dequeueRes = await this.queue.dequeueBatch(this.batchSize);
        if (dequeueRes.items.length === 0) return;

        const startTime = Date.now();
        try {
            const result = await this.ingest(dequeueRes.items);
            const elapsed = Date.now() - startTime;

            if (result.failed > 0) {
                if (dequeueRes.ackHandle) {
                    await this.queue.nack(
                        dequeueRes.ackHandle,
                        `${result.failed} of ${result.totalProcessed} logs failed database insertion`
                    );
                }
                console.error(
                    `[IngestionWorker] Failed ${result.failed}/${result.totalProcessed} logs`
                );
                return;
            }

            if (dequeueRes.ackHandle) {
                await this.queue.ack(dequeueRes.ackHandle);
            }

            console.log(
                `[IngestionWorker] Processed ${result.inserted}/${result.totalProcessed} logs in ${elapsed}ms`
            );
        } catch (error) {
            if (dequeueRes.ackHandle) {
                try {
                    await this.queue.nack(
                        dequeueRes.ackHandle,
                        error instanceof Error ? error.message : String(error)
                    );
                } catch (nackError) {
                    console.error("[IngestionWorker] Could not release failed batch; its lease will expire:", nackError);
                }
            }
            console.error("[IngestionWorker] Processing crashed before acknowledgement:", error);
            throw error;
        }
    }
}

// Global singleton worker instance for dev or embedded runner
const globalForWorker = globalThis as unknown as { ingestionWorker?: IngestionWorker };

export const ingestionWorker = globalForWorker.ingestionWorker ?? new IngestionWorker();

if (process.env.NODE_ENV !== "production") {
    globalForWorker.ingestionWorker = ingestionWorker;
}
