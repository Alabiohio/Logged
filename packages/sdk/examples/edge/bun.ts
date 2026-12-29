import { Logged } from "@oheoco/logged";

Bun.serve({
  async fetch() {
    const apiKey = process.env.LOGGED_API_KEY;
    if (!apiKey) return new Response("Missing LOGGED_API_KEY", { status: 500 });

    const logger = new Logged({
      apiKey,
      apiVersion: "v2",
      maxBatchSize: 1,
      flushIntervalMs: 0,
      maxRetries: 1,
    });
    try {
      logger.info("Bun request completed", { runtime: "bun" });
      await logger.close();
      return new Response("ok");
    } catch (error) {
      console.error("Logged delivery failed", error);
      return new Response("logging unavailable", { status: 502 });
    }
  },
});
