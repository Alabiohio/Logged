import { replayV2DeadLetterBatch } from "@/lib/worker/v2-ingestion-worker";

async function main() {
    const batchId = process.argv[2];
    if (!batchId) {
        throw new Error("Usage: npm run replay:v2-dead-letter -- <batch-id>");
    }

    const replayed = await replayV2DeadLetterBatch(batchId);
    if (!replayed) {
        throw new Error(`Dead-letter batch '${batchId}' was not found or is not replayable.`);
    }
    console.info(`[V2Worker] Requeued dead-letter batch ${batchId}`);
}

main().catch((error: unknown) => {
    console.error("[V2Worker] Dead-letter replay failed:", error);
    process.exitCode = 1;
});
