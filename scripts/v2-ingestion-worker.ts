import { V2IngestionWorker } from "@/lib/worker/v2-ingestion-worker";

const worker = new V2IngestionWorker();
process.once("SIGTERM", () => worker.stop());
process.once("SIGINT", () => worker.stop());

worker.run().catch((error: unknown) => {
    console.error("[V2Worker] Worker exited unexpectedly:", error);
    process.exitCode = 1;
});
