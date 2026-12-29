import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Logged } from "../src/logger";
import { Transport } from "../src/transport";
import type { LoggedConfig, LogPayload } from "../src/types";

interface FetchCall {
  input: RequestInfo | URL;
  init?: RequestInit;
}

function response(status = 202, headers?: HeadersInit): Response {
  const body = status >= 200 && status < 300
    ? JSON.stringify({
        success: true,
        accepted: 1,
        queued: 1,
        rejected: 0,
        rejectedEvents: [],
        events: [],
        requestId: "req_test",
      })
    : null;
  return new Response(body, { status, headers });
}

function eventBody(call: FetchCall): { events?: LogPayload[]; logs?: LogPayload[] } {
  const init = call.init;
  assert.ok(init);
  assert.equal(typeof init.body, "string");
  return JSON.parse(init.body as string) as { events?: LogPayload[]; logs?: LogPayload[] };
}

test("v2 uses the conformance event shape, UTC timestamps, and SDK headers", async () => {
  const calls: FetchCall[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ input, init });
    return response();
  };
  const config: LoggedConfig = {
    apiKey: "test-key",
    apiVersion: "v2",
    baseUrl: "http://localhost:3000",
    environment: "production",
    flushIntervalMs: 60_000,
  };
  const transport = new Transport(config, fetcher);
  const fixture = JSON.parse(
    readFileSync(new URL("../../../conformance/v2/valid/single-event.json", import.meta.url), "utf8"),
  ) as LogPayload;
  fixture.timestamp = "2026-12-26T18:00:00+01:00";

  transport.send(fixture);
  await transport.flush();

  assert.equal(calls.length, 1);
  assert.equal(String(calls[0].input), "http://localhost:3000/api/v2/logs");
  const headers = new Headers(calls[0].init?.headers);
  assert.equal(headers.get("Authorization"), "Bearer test-key");
  assert.equal(headers.get("X-Logged-SDK"), "@oheoco/logged");
  assert.ok(headers.get("X-Logged-SDK-Version"));
  assert.ok(headers.get("Idempotency-Key"));

  const body = eventBody(calls[0]);
  assert.equal(body.events?.length, 1);
  assert.equal(body.events?.[0].eventId, "evt_checkout_01");
  assert.equal(body.events?.[0].timestamp, "2026-12-26T17:00:00.000Z");
  assert.equal(body.events?.[0].environment, "production");
});

test("v1 remains the default and keeps its legacy endpoint and envelope", async () => {
  const calls: FetchCall[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ input, init });
    return response(200);
  };
  const transport = new Transport({
    apiKey: "test-key",
    baseUrl: "http://localhost:3000",
    flushIntervalMs: 60_000,
  }, fetcher);

  transport.send({ level: "info", message: "legacy event" });
  await transport.flush();

  assert.equal(String(calls[0].input), "http://localhost:3000/api/v1/logs");
  assert.deepEqual(eventBody(calls[0]), {
    logs: [{ level: "info", message: "legacy event" }],
  });
  const headers = new Headers(calls[0].init?.headers);
  assert.equal(headers.has("Idempotency-Key"), false);
  assert.equal(headers.has("X-Logged-SDK"), false);
});

test("browser credentials automatically use v2 and server credentials are rejected for browser v2", async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {},
  });

  try {
    const calls: FetchCall[] = [];
    const transport = new Transport({
      apiKey: "lgbr_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      baseUrl: "http://localhost:3000",
      flushIntervalMs: 60_000,
    }, async (input, init) => {
      calls.push({ input, init });
      return response();
    });
    transport.send({ level: "info", message: "browser event" });
    await transport.flush();

    assert.equal(String(calls[0].input), "http://localhost:3000/api/v2/logs");
    assert.equal(
      new Headers(calls[0].init?.headers).get("Authorization"),
      "Bearer lgbr_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    );

    assert.throws(() => new Transport({
      apiKey: "server-key",
      apiVersion: "v2",
    }), /restricted browser credential/);
    assert.throws(() => new Transport({
      apiKey: "lgbr_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      apiVersion: "v1",
    }), /require apiVersion 'v2'/);
  } finally {
    if (originalWindow) {
      Object.defineProperty(globalThis, "window", originalWindow);
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }
  }
});

test("batch size limits split requests by event count and UTF-8 bytes", async () => {
  const calls: FetchCall[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ input, init });
    return response();
  };
  const transport = new Transport({
    apiKey: "test-key",
    apiVersion: "v2",
    maxBatchSize: 2,
    maxBatchBytes: 1200,
    flushIntervalMs: 60_000,
  }, fetcher);

  for (let index = 0; index < 3; index += 1) {
    transport.send({
      level: "info",
      message: "x".repeat(600),
      eventId: `evt_${index}`,
      timestamp: "2026-12-26T17:00:00.000Z",
      source: "server",
    });
  }
  await transport.flush();

  const events = calls.flatMap((call) => eventBody(call).events ?? []);
  assert.equal(events.length, 3);
  assert.ok(calls.length > 1);
  assert.ok(calls.every((call) => (
    new TextEncoder().encode(call.init?.body as string).byteLength <= 1200
  )));

  const countCalls: FetchCall[] = [];
  const countLimited = new Transport({
    apiKey: "test-key",
    apiVersion: "v2",
    maxBatchSize: 2,
    flushIntervalMs: 60_000,
  }, async (input, init) => {
    countCalls.push({ input, init });
    return response();
  });
  for (let index = 0; index < 3; index += 1) {
    countLimited.send({ level: "info", message: `event ${index}` });
  }
  await countLimited.flush();
  assert.deepEqual(countCalls.map((call) => eventBody(call).events?.length), [2, 1]);
});

test("retries reuse the exact body and idempotency key", async () => {
  const calls: FetchCall[] = [];
  let attempts = 0;
  const transport = new Transport({
    apiKey: "test-key",
    apiVersion: "v2",
    flushIntervalMs: 60_000,
    maxRetries: 1,
    retryBaseDelayMs: 0,
    maxRetryDelayMs: 0,
  }, async (input, init) => {
    calls.push({ input, init });
    attempts += 1;
    return attempts === 1 ? response(503, { "Retry-After": "0" }) : response();
  });

  transport.send({ level: "error", message: "retry me" });
  await transport.flush();

  assert.equal(calls.length, 2);
  assert.equal(calls[0].init?.body, calls[1].init?.body);
  const generatedEvent = eventBody(calls[0]).events?.[0];
  assert.match(generatedEvent?.eventId ?? "", /^evt_[0-9a-f]{32}$/);
  assert.match(generatedEvent?.timestamp ?? "", /Z$/);
  assert.equal(
    new Headers(calls[0].init?.headers).get("Idempotency-Key"),
    new Headers(calls[1].init?.headers).get("Idempotency-Key"),
  );
});

test("v2 does not retry server statuses outside the contract retry set", async () => {
  let calls = 0;
  const transport = new Transport({
    apiKey: "test-key",
    apiVersion: "v2",
    flushIntervalMs: 60_000,
    maxRetries: 3,
    retryBaseDelayMs: 0,
    maxRetryDelayMs: 0,
  }, async () => {
    calls += 1;
    return response(501);
  });

  transport.send({ level: "error", message: "do not retry 501" });
  await assert.rejects(transport.flush(), /501/);
  assert.equal(calls, 1);
});

test("v2 partial rejections are reported without retrying accepted events", async () => {
  const errors: Error[] = [];
  let attempts = 0;
  const transport = new Transport({
    apiKey: "test-key",
    apiVersion: "v2",
    flushIntervalMs: 60_000,
    maxRetries: 2,
    onError: (error) => errors.push(error),
  }, async () => {
    attempts += 1;
    return new Response(JSON.stringify({
      success: true,
      accepted: 1,
      queued: 1,
      rejected: 1,
      rejectedEvents: [{
        index: 1,
        error: {
          code: "INVALID_LOG_LEVEL",
          message: "Field 'level' is invalid.",
          requestId: "req_test",
        },
      }],
      events: [],
      requestId: "req_test",
    }), { status: 202 });
  });

  transport.send({ level: "info", message: "accepted" });
  transport.send({ level: "info", message: "rejected by server" });
  await transport.flush();

  assert.equal(attempts, 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /INVALID_LOG_LEVEL/);
});

test("permanently rejected batches do not block later queued events", async () => {
  const calls: FetchCall[] = [];
  let attempts = 0;
  const transport = new Transport({
    apiKey: "test-key",
    apiVersion: "v2",
    maxBatchSize: 1,
    flushIntervalMs: 60_000,
    onError: () => {},
  }, async (input, init) => {
    calls.push({ input, init });
    attempts += 1;
    return attempts === 1 ? response(400) : response();
  });

  transport.send({ level: "info", message: "invalid batch" });
  transport.send({ level: "info", message: "later event" });
  await assert.rejects(transport.flush(), /400/);

  assert.equal(calls.length, 2);
  assert.equal(eventBody(calls[1]).events?.[0].message, "later event");
});

test("daily browser quota responses are reported without pointless retries", async () => {
  let calls = 0;
  const transport = new Transport({
    apiKey: "lgbr_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    apiVersion: "v2",
    flushIntervalMs: 60_000,
    maxRetries: 3,
  }, async () => {
    calls += 1;
    return new Response(JSON.stringify({
      success: false,
      error: { code: "BROWSER_DAILY_QUOTA_EXCEEDED", message: "Quota reached." },
    }), { status: 429 });
  });

  transport.send({ level: "info", message: "quota test" });
  await assert.rejects(transport.flush(), /returned 429/);
  assert.equal(calls, 1);
});

test("failed flush retains its batch and close flushes then rejects new events", async () => {
  const calls: FetchCall[] = [];
  let shouldFail = true;
  const transport = new Transport({
    apiKey: "test-key",
    apiVersion: "v2",
    flushIntervalMs: 60_000,
    maxRetries: 0,
  }, async (input, init) => {
    calls.push({ input, init });
    if (shouldFail) throw new Error("temporary network failure");
    return response();
  });

  transport.send({ level: "info", message: "retain me" });
  await assert.rejects(transport.flush(), /Failed to send logs/);
  shouldFail = false;
  await transport.close();

  assert.equal(calls.length, 2);
  assert.equal(calls[0].init?.body, calls[1].init?.body);
  assert.equal(
    new Headers(calls[0].init?.headers).get("Idempotency-Key"),
    new Headers(calls[1].init?.headers).get("Idempotency-Key"),
  );
  assert.throws(() => transport.send({ level: "info", message: "after close" }), /closing/);
});

test("single events over the configured UTF-8 request limit are rejected", () => {
  const transport = new Transport({
    apiKey: "test-key",
    apiVersion: "v2",
    maxBatchBytes: 512,
  }, async () => response());

  assert.throws(() => transport.send({
    level: "info",
    message: "🙂".repeat(200),
  }), /maxBatchBytes/);
});

test("request timeout aborts the HTTP attempt and reports failure", async () => {
  const transport = new Transport({
    apiKey: "test-key",
    apiVersion: "v2",
    timeoutMs: 1,
    maxRetries: 0,
    flushIntervalMs: 60_000,
  }, async (_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      reject(new DOMException("The request timed out.", "AbortError"));
    }, { once: true });
  }));

  transport.send({ level: "error", message: "timeout" });
  await assert.rejects(transport.flush(), /Failed to send logs/);
});

test("Logged exposes flush and close lifecycle methods", async () => {
  const calls: FetchCall[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    calls.push({ input, init });
    return response(200);
  };

  try {
    const logger = new Logged({
      apiKey: "test-key",
      flushIntervalMs: 60_000,
    });
    logger.info("flush through logger");
    await logger.flush();
    logger.info("close flushes pending logs");
    await logger.close();

    assert.equal(calls.length, 2);
    assert.throws(() => logger.info("closed logger"), /closing/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
