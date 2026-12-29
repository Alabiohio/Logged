import crypto from "crypto";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { logs, usage, v2EventReservations, v2IdempotencyReservations, v2IngestionBatches, v2WorkerHeartbeats } from "@/db/schema";
import { toV2LogRecord } from "@/lib/logs/v2-ingestion";
import type { V2QueuedEvent } from "@/lib/logs/v2-contract";
import { getCurrentPeriod } from "@/lib/billing/usage";

const LEASE_DURATION_MS = 60_000;
const MAX_ATTEMPTS = 8;
const MAX_RETRY_DELAY_MS = 5 * 60_000;

interface LeasedBatch {
    id: string;
    leaseToken: string;
    userId: string;
    payload: V2QueuedEvent[];
    attempts: number;
}

export interface V2QueueMetrics {
    queued: number;
    leased: number;
    deadLettered: number;
    oldestQueuedAt: string | null;
    oldestQueuedDelayMs: number;
    workerLastHeartbeatAt: string | null;
    retrying: number;
}

export class V2IngestionWorker {
    readonly workerId = `v2worker_${process.pid}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    private readonly startedAt = new Date();
    private running = false;
    private processedBatches = 0;
    private failedBatches = 0;
    private lastError: string | null = null;
    private lastMetricsAt = 0;
    private lastCleanupAt = 0;

    constructor(
        private readonly pollIntervalMs = 1000,
        private readonly onMetrics?: (metrics: V2QueueMetrics) => void
    ) {}

    async run(): Promise<void> {
        this.running = true;
        console.info(`[V2Worker] Started ${this.workerId}`);
        while (this.running) {
            try {
                await this.writeHeartbeat();
                const batch = await this.leaseBatch();
                if (batch) {
                    await this.processLeasedBatch(batch);
                } else {
                    await this.sleep(this.pollIntervalMs);
                }

                if (Date.now() - this.lastCleanupAt >= 5 * 60_000) {
                    await this.expireIdempotencyReservations();
                    this.lastCleanupAt = Date.now();
                }
                if (Date.now() - this.lastMetricsAt >= 30_000) {
                    const metrics = await getV2QueueMetrics();
                    this.onMetrics?.(metrics);
                    console.info("[V2Worker] Queue metrics", JSON.stringify(metrics));
                    this.lastMetricsAt = Date.now();
                }
            } catch (error) {
                this.failedBatches += 1;
                this.lastError = error instanceof Error ? error.message : String(error);
                console.error("[V2Worker] Poll or processing error:", error);
                await this.sleep(this.pollIntervalMs);
            }
        }
    }

    stop(): void {
        this.running = false;
    }

    private async leaseBatch(): Promise<LeasedBatch | null> {
        const now = new Date();
        const leaseToken = crypto.randomUUID();
        const leaseExpiresAt = new Date(now.getTime() + LEASE_DURATION_MS);

        return db.transaction(async (tx) => {
            const exhausted = await tx
                .update(v2IngestionBatches)
                .set({
                    status: "dead_letter",
                    deadLetteredAt: now,
                    leaseOwner: null,
                    leaseToken: null,
                    leaseExpiresAt: null,
                    lastError: "Lease expired after maximum retry attempts.",
                })
                .where(and(
                    eq(v2IngestionBatches.status, "leased"),
                    lt(v2IngestionBatches.leaseExpiresAt, now),
                    sql`${v2IngestionBatches.attempts} >= ${MAX_ATTEMPTS}`
                ))
                .returning({ id: v2IngestionBatches.id });
            if (exhausted.length > 0) {
                await tx
                    .update(v2EventReservations)
                    .set({ status: "dead_letter" })
                    .where(and(
                        inArray(v2EventReservations.batchId, exhausted.map((row) => row.id)),
                        eq(v2EventReservations.status, "queued")
                    ));
            }

            const result = await tx.execute(sql`
                WITH picked AS (
                    SELECT id
                    FROM "v2_ingestion_batches"
                    WHERE "attempts" < ${MAX_ATTEMPTS}
                      AND (
                        ("status" = 'queued' AND "available_at" <= ${now})
                        OR ("status" = 'leased' AND "lease_expires_at" <= ${now})
                      )
                    ORDER BY "enqueued_at" ASC
                    LIMIT 1
                    FOR UPDATE SKIP LOCKED
                )
                UPDATE "v2_ingestion_batches" AS batch
                SET "status" = 'leased',
                    "attempts" = batch."attempts" + 1,
                    "lease_owner" = ${this.workerId},
                    "lease_token" = ${leaseToken},
                    "lease_expires_at" = ${leaseExpiresAt},
                    "last_error" = NULL
                FROM picked
                WHERE batch."id" = picked.id
                RETURNING batch."id", batch."user_id", batch."payload", batch."attempts"
            `);
            const row = result.rows[0] as {
                id: string;
                user_id: string;
                payload: V2QueuedEvent[];
                attempts: number;
            } | undefined;
            if (!row) return null;
            return {
                id: row.id,
                leaseToken,
                userId: row.user_id,
                payload: row.payload,
                attempts: row.attempts,
            };
        });
    }

    private async processLeasedBatch(batch: LeasedBatch): Promise<void> {
        try {
            await db.transaction(async (tx) => {
                const [current] = await tx
                    .select({ id: v2IngestionBatches.id })
                    .from(v2IngestionBatches)
                    .where(and(
                        eq(v2IngestionBatches.id, batch.id),
                        eq(v2IngestionBatches.status, "leased"),
                        eq(v2IngestionBatches.leaseToken, batch.leaseToken)
                    ))
                    .for("update")
                    .limit(1);
                if (!current) return;

                const records = batch.payload.map(toV2LogRecord);
                const inserted = records.length > 0
                    ? await tx
                        .insert(logs)
                        .values(records)
                        .onConflictDoNothing({ target: [logs.projectId, logs.eventId] })
                        .returning({ id: logs.id, eventId: logs.eventId })
                    : [];
                const insertedEventIds = new Set(
                    inserted.map((row) => row.eventId).filter((eventId): eventId is string => eventId !== null)
                );

                if (inserted.length > 0) {
                    const { periodStart, periodEnd } = getCurrentPeriod();
                    await tx
                        .insert(usage)
                        .values({
                            id: crypto.randomUUID(),
                            userId: batch.userId,
                            periodStart,
                            periodEnd,
                            logsCount: inserted.length,
                            createdAt: new Date(),
                            updatedAt: new Date(),
                        })
                        .onConflictDoUpdate({
                            target: [usage.userId, usage.periodStart],
                            set: {
                                logsCount: sql`${usage.logsCount} + ${inserted.length}`,
                                updatedAt: new Date(),
                            },
                        });
                }

                const allEventIds = batch.payload.map((event) => event.eventId);
                const duplicateEventIds = allEventIds.filter((eventId) => !insertedEventIds.has(eventId));
                if (insertedEventIds.size > 0) {
                    await tx
                        .update(v2EventReservations)
                        .set({ status: "inserted", completedAt: new Date() })
                        .where(and(
                            eq(v2EventReservations.batchId, batch.id),
                            inArray(v2EventReservations.eventId, [...insertedEventIds])
                        ));
                }
                if (duplicateEventIds.length > 0) {
                    await tx
                        .update(v2EventReservations)
                        .set({ status: "duplicate", completedAt: new Date() })
                        .where(and(
                            eq(v2EventReservations.batchId, batch.id),
                            inArray(v2EventReservations.eventId, duplicateEventIds)
                        ));
                }

                await tx
                    .update(v2IngestionBatches)
                    .set({
                        status: "acknowledged",
                        acknowledgedAt: new Date(),
                        leaseOwner: null,
                        leaseToken: null,
                        leaseExpiresAt: null,
                        lastError: null,
                    })
                    .where(and(
                        eq(v2IngestionBatches.id, batch.id),
                        eq(v2IngestionBatches.leaseToken, batch.leaseToken)
                    ));
            });
            this.processedBatches += 1;
            this.lastError = null;
        } catch (error) {
            this.failedBatches += 1;
            this.lastError = error instanceof Error ? error.message : String(error);
            await this.retryOrDeadLetter(batch, this.lastError);
            console.error(`[V2Worker] Batch ${batch.id} failed and was scheduled for retry:`, error);
        }
    }

    private async retryOrDeadLetter(batch: LeasedBatch, message: string): Promise<void> {
        const now = new Date();
        const deadLetter = batch.attempts >= MAX_ATTEMPTS;
        const backoffMs = Math.min(1000 * 2 ** Math.max(0, batch.attempts - 1), MAX_RETRY_DELAY_MS);
        const jitterMs = Math.floor(Math.random() * Math.max(1, backoffMs * 0.25));
        const availableAt = new Date(now.getTime() + backoffMs + jitterMs);

        await db.transaction(async (tx) => {
            const updated = await tx
                .update(v2IngestionBatches)
                .set({
                    status: deadLetter ? "dead_letter" : "queued",
                    availableAt,
                    deadLetteredAt: deadLetter ? now : null,
                    leaseOwner: null,
                    leaseToken: null,
                    leaseExpiresAt: null,
                    lastError: message.slice(0, 4000),
                })
                .where(and(
                    eq(v2IngestionBatches.id, batch.id),
                    eq(v2IngestionBatches.status, "leased"),
                    eq(v2IngestionBatches.leaseToken, batch.leaseToken)
                ))
                .returning({ id: v2IngestionBatches.id });

            if (deadLetter && updated.length > 0) {
                await tx
                    .update(v2EventReservations)
                    .set({ status: "dead_letter" })
                    .where(and(
                        eq(v2EventReservations.batchId, batch.id),
                        eq(v2EventReservations.status, "queued")
                    ));
            }
        });
    }

    private async writeHeartbeat(): Promise<void> {
        const now = new Date();
        await db
            .insert(v2WorkerHeartbeats)
            .values({
                workerId: this.workerId,
                startedAt: this.startedAt,
                heartbeatAt: now,
                processedBatches: this.processedBatches,
                failedBatches: this.failedBatches,
                lastError: this.lastError,
            })
            .onConflictDoUpdate({
                target: v2WorkerHeartbeats.workerId,
                set: {
                    heartbeatAt: now,
                    processedBatches: this.processedBatches,
                    failedBatches: this.failedBatches,
                    lastError: this.lastError,
                },
            });
    }

    private async expireIdempotencyReservations(): Promise<void> {
        await db
            .delete(v2IdempotencyReservations)
            .where(lt(v2IdempotencyReservations.expiresAt, new Date()));
    }

    private sleep(ms: number): Promise<void> {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }
}

export async function getV2QueueMetrics(): Promise<V2QueueMetrics> {
    const now = new Date();
    const queueResult = await db.execute(sql`
        SELECT
            COUNT(*) FILTER (WHERE "status" = 'queued')::int AS queued,
            COUNT(*) FILTER (WHERE "status" = 'leased')::int AS leased,
            COUNT(*) FILTER (WHERE "status" = 'dead_letter')::int AS dead_lettered,
            COUNT(*) FILTER (WHERE "status" = 'queued' AND "attempts" > 1)::int AS retrying,
            MIN("enqueued_at") FILTER (WHERE "status" = 'queued') AS oldest_queued_at
        FROM "v2_ingestion_batches"
    `);
    const workerResult = await db
        .select({ heartbeatAt: v2WorkerHeartbeats.heartbeatAt })
        .from(v2WorkerHeartbeats)
        .orderBy(sql`${v2WorkerHeartbeats.heartbeatAt} DESC`)
        .limit(1);
    const row = queueResult.rows[0] as {
        queued: number;
        leased: number;
        dead_lettered: number;
        retrying: number;
        oldest_queued_at: Date | null;
    };
    const oldestQueuedAt = row.oldest_queued_at ? new Date(row.oldest_queued_at) : null;
    return {
        queued: row.queued,
        leased: row.leased,
        deadLettered: row.dead_lettered,
        retrying: row.retrying,
        oldestQueuedAt: oldestQueuedAt?.toISOString() ?? null,
        oldestQueuedDelayMs: oldestQueuedAt ? Math.max(0, now.getTime() - oldestQueuedAt.getTime()) : 0,
        workerLastHeartbeatAt: workerResult[0]?.heartbeatAt.toISOString() ?? null,
    };
}

export async function replayV2DeadLetterBatch(batchId: string): Promise<boolean> {
    return db.transaction(async (tx) => {
        const updated = await tx
            .update(v2IngestionBatches)
            .set({
                status: "queued",
                attempts: 0,
                availableAt: new Date(),
                deadLetteredAt: null,
                leaseOwner: null,
                leaseToken: null,
                leaseExpiresAt: null,
                lastError: null,
            })
            .where(and(
                eq(v2IngestionBatches.id, batchId),
                eq(v2IngestionBatches.status, "dead_letter")
            ))
            .returning({ id: v2IngestionBatches.id });
        if (updated.length === 0) return false;
        await tx
            .update(v2EventReservations)
            .set({ status: "queued", completedAt: null })
            .where(eq(v2EventReservations.batchId, batchId));
        return true;
    });
}

