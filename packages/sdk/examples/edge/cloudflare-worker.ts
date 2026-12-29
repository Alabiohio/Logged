import { Logged } from "@oheoco/logged";

interface Env {
  LOGGED_API_KEY: string;
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export default {
  async fetch(_request: Request, env: Env, context: ExecutionContext): Promise<Response> {
    const logger = new Logged({
      apiKey: env.LOGGED_API_KEY,
      apiVersion: "v2",
      maxBatchSize: 1,
      flushIntervalMs: 0,
      maxRetries: 1,
    });

    try {
      logger.info("Cloudflare Worker request completed", { runtime: "cloudflare-workers" });
      context.waitUntil(
        logger.close().catch((error: unknown) => {
          console.error("Logged delivery failed", error);
        }),
      );
      return new Response("ok");
    } catch (error) {
      console.error("Could not queue Logged event", error);
      return new Response("logging unavailable", { status: 502 });
    }
  },
};
