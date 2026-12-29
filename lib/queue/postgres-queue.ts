import crypto from "crypto";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { v1IngestionQueue } from "@/db/schema";
import type {
    DequeueResult,
    EnqueueResult,
    LogQueueAdapter,
    LogQueueItem,
} from "./types";

const LEASE_DURATION_MS = 60_000;
const MAX_ATTEMPTS = 5;

export class PostgresQueueAdapter implements LogQueueAdapter {
    async enqueueBatch(items: LogQueueItem[]): Promise<EnqueueResult> {
        if (items.length === 0) {
            return { success: true, queuedCount: 0, jobId: "job_empty" };
        }

        await db
            .insert(v1IngestionQueue)
            .values(items.map((item) => ({
                id: item.id,
                payload: item,
                status: "queued",
                attempts: 0,
            })))
            .onConflictDoNothing({ target: v1IngestionQueue.id });

        return {
            success: true,
            queuedCount: items.length,
            jobId: `job_${crypto.randomUUID().replace(/-/g, "")}`,
        };
    }

    async dequeueBatch(batchSize: number): Promise<DequeueResult> {
        if (batchSize < 1) return { items: [] };

        const now = new Date();
        const leaseToken = crypto.randomUUID();
        const leaseExpiresAt = new Date(now.getTime() + LEASE_DURATION_MS);

        return db.transaction(async (tx) => {
            const result = await tx.execute(sql`
                WITH picked AS (
                    SELECT id
                    FROM "v1_ingestion_queue"
                    WHERE "status" = 'queued'
                       OR ("status" = 'leased' AND "lease_expires_at" <= ${now})
                    ORDER BY "enqueued_at" ASC
                    LIMIT ${batchSize}
                    FOR UPDATE SKIP LOCKED
                )
                UPDATE "v1_ingestion_queue" AS queue
                SET "status" = 'leased',
                    "attempts" = queue."attempts" + 1,
                    "lease_token" = ${leaseToken},
                    "leased_at" = ${now},
                    "lease_expires_at" = ${leaseExpiresAt},
                    "last_error" = NULL
                FROM picked
                WHERE queue."id" = picked.id
                RETURNING queue."payload"
            `);
            const rows = result.rows as Array<{ payload: LogQueueItem }>;
            if (rows.length === 0) return { items: [] };

            return {
                items: rows.map((row) => row.payload),
                ackHandle: leaseToken,
            };
        });
    }

    async ack(ackHandle: string): Promise<void> {
        await db
            .delete(v1IngestionQueue)
            .where(andLease(ackHandle));
    }

    async nack(ackHandle: string, error?: string): Promise<void> {
        await db
            .update(v1IngestionQueue)
            .set({
                status: sql`CASE WHEN "attempts" >= ${MAX_ATTEMPTS} THEN 'dead_letter' ELSE 'queued' END`,
                leaseToken: null,
                leaseExpiresAt: null,
                leasedAt: null,
                lastError: error?.slice(0, 4000) ?? "v1 worker processing failed",
            })
            .where(andLease(ackHandle));
    }

    async length(): Promise<number> {
        const result = await db.execute(sql`
            SELECT COUNT(*)::int AS count
            FROM "v1_ingestion_queue"
            WHERE "status" = 'queued'
               OR ("status" = 'leased' AND "lease_expires_at" <= now())
        `);
        const row = (result.rows as Array<{ count: number }>)[0];
        return row?.count ?? 0;
    }

}

function andLease(leaseToken: string) {
    return sql`${v1IngestionQueue.status} = 'leased' AND ${v1IngestionQueue.leaseToken} = ${leaseToken}`;
}
