import crypto from "node:crypto";
import dotenv from "dotenv";

const EVENT_COUNT = 5;

async function main() {
  dotenv.config({ path: ".env.local", override: true });

  const apiKey = process.env.LOGGED_API_KEY;
  if (!apiKey) {
    throw new Error("Set LOGGED_API_KEY in .env.local before running this script.");
  }
  if (!process.env.DATABASE_URL) {
    throw new Error("Set DATABASE_URL in .env.local before running this script.");
  }

  const [{ Logged }, { POST }, { NextRequest }, { neon }] = await Promise.all([
    import("../packages/sdk/src/logger"),
    import("../app/api/v2/logs/route"),
    import("next/server"),
    import("@neondatabase/serverless"),
  ]);

  const originalFetch = globalThis.fetch;
  const runId = crypto.randomUUID();
  let responseStatus = 0;
  let responseBody: Record<string, unknown> | undefined;

  try {
    globalThis.fetch = async (input, init) => {
      const requestUrl = new URL(String(input));
      if (requestUrl.origin !== "http://localhost:3000" || requestUrl.pathname !== "/api/v2/logs") {
        return originalFetch(input, init);
      }

      const request = new Request(String(input), init);
      const response = await POST(new NextRequest(request));
      responseStatus = response.status;
      responseBody = await response.clone().json() as Record<string, unknown>;
      return response;
    };

    const logger = new Logged({
      apiKey,
      apiVersion: "v2",
      baseUrl: "http://localhost:3000",
      environment: "development",
      maxRetries: 0,
      flushIntervalMs: 60_000,
    });

    for (let index = 0; index < EVENT_COUNT; index += 1) {
      logger.info(`JavaScript v2 test ${runId} event ${index + 1}`, {
        testRun: "js-v2-smoke",
        runId,
        sequence: index + 1,
      });
    }

    await logger.flush();
    await logger.close();
  } finally {
    globalThis.fetch = originalFetch;
  }

  if (
    responseStatus !== 202 ||
    responseBody?.success !== true ||
    responseBody.accepted !== EVENT_COUNT ||
    responseBody.queued !== EVENT_COUNT ||
    responseBody.rejected !== 0 ||
    typeof responseBody.requestId !== "string"
  ) {
    throw new Error(`Unexpected v2 response (${responseStatus}): ${JSON.stringify(responseBody)}`);
  }

  const sql = neon(process.env.DATABASE_URL);
  const deadline = Date.now() + 30_000;
  let batch: { id: string; status: string; accepted_count: number; last_error: string | null } | undefined;
  let insertedLogCount = 0;

  while (Date.now() < deadline) {
    const batches = await sql`
      SELECT id, status, accepted_count, last_error
      FROM v2_ingestion_batches
      WHERE request_id = ${responseBody.requestId}
      LIMIT 1
    `;
    batch = batches[0] as typeof batch;
    if (!batch) {
      throw new Error("The accepted v2 request has no durable ingestion batch.");
    }

    const insertedLogs = await sql`
      SELECT count(*)::integer AS count
      FROM log
      WHERE environment = 'development'
        AND metadata LIKE ${`%${runId}%`}
    `;
    insertedLogCount = Number(insertedLogs[0]?.count ?? 0);

    if (batch.status === "acknowledged" && insertedLogCount === EVENT_COUNT) break;
    if (batch.status === "dead_letter") {
      throw new Error(`The v2 worker dead-lettered the batch: ${batch.last_error ?? "no error details"}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  if (
    !batch ||
    batch.status !== "acknowledged" ||
    batch.accepted_count !== EVENT_COUNT ||
    insertedLogCount !== EVENT_COUNT
  ) {
    throw new Error(
      `The worker did not finish within 30 seconds (status: ${batch?.status ?? "missing"}, inserted: ${insertedLogCount}/${EVENT_COUNT}).`
    );
  }

  console.log(JSON.stringify({
    sdk: "JavaScript source SDK",
    api: "v2",
    testRun: runId,
    status: responseStatus,
    accepted: responseBody.accepted,
    queued: responseBody.queued,
    rejected: responseBody.rejected,
    durableBatchStatus: batch.status,
    durableBatchCount: batch.accepted_count,
    insertedLogs: insertedLogCount,
  }));
  process.exit(0);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
