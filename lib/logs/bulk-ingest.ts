import { db } from "@/lib/db";
import { logs, usage } from "@/db/schema";
import type { LogQueueItem } from "@/lib/queue/types";
import { getCurrentPeriod } from "@/lib/billing/usage";
import { sql } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";

const DB_BATCH_CHUNK_SIZE = 1000;

export interface BulkIngestResult {
    totalProcessed: number;
    inserted: number;
    failed: number;
}

/**
 * Perform high-throughput bulk database insertion for dequeued log items.
 * Groups log insertions into optimal chunk sizes and aggregates usage counts per user.
 */
export async function bulkIngestLogs(items: LogQueueItem[]): Promise<BulkIngestResult> {
    if (items.length === 0) {
        return { totalProcessed: 0, inserted: 0, failed: 0 };
    }

    const logRecords = items.map((item) => ({
        id: item.id,
        ...item.log,
    }));

    try {
        return await db.transaction(async (tx) => {
            let insertedCount = 0;
            const insertedIds = new Set<string>();

            for (let i = 0; i < logRecords.length; i += DB_BATCH_CHUNK_SIZE) {
                const chunk = logRecords.slice(i, i + DB_BATCH_CHUNK_SIZE);
                const inserted = await tx
                    .insert(logs)
                    .values(chunk)
                    .onConflictDoNothing({ target: logs.id })
                    .returning({ id: logs.id });
                insertedCount += inserted.length;
                for (const row of inserted) insertedIds.add(row.id);
            }

            const userCounts = new Map<string, number>();
            const userByLogId = new Map(items.map((item) => [item.id, item.userId]));
            for (const id of insertedIds) {
                const userId = userByLogId.get(id);
                if (userId) {
                    userCounts.set(userId, (userCounts.get(userId) ?? 0) + 1);
                }
            }

            if (userCounts.size > 0) {
                const { periodStart, periodEnd } = getCurrentPeriod();
                for (const [userId, count] of userCounts.entries()) {
                    await tx
                        .insert(usage)
                        .values({
                            id: uuidv4(),
                            userId,
                            periodStart,
                            periodEnd,
                            logsCount: count,
                            createdAt: new Date(),
                            updatedAt: new Date(),
                        })
                        .onConflictDoUpdate({
                            target: [usage.userId, usage.periodStart],
                            set: {
                                logsCount: sql`${usage.logsCount} + ${count}`,
                                updatedAt: new Date(),
                            },
                        });
                }
            }

            return {
                totalProcessed: items.length,
                inserted: insertedCount,
                failed: 0,
            };
        });
    } catch (error) {
        console.error("[BulkIngest] Batch transaction failed; batch will be retried:", error);
        return {
            totalProcessed: items.length,
            inserted: 0,
            failed: items.length,
        };
    }
}
