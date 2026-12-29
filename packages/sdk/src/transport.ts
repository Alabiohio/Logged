import type { ApiVersion, LogPayload, LoggedConfig } from "./types";
import { redactLogPayload } from "./utils/redact";

const DEFAULT_BASE_URL = "https://logged.oheo.site";
const MAX_EVENTS_PER_REQUEST = 100;
const MAX_REQUEST_BYTES = 256 * 1024;
const DEFAULT_FLUSH_INTERVAL_MS = 100;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 250;
const DEFAULT_MAX_RETRY_DELAY_MS = 5_000;
const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const SDK_NAME = "@oheoco/logged";
const SDK_VERSION = "0.1.18";

interface SerializedBatch {
  body: string;
  idempotencyKey?: string;
}

class DeliveryError extends Error {
  constructor(
    message: string,
    readonly retainBatch: boolean,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
  }
}

function integerOption(
  name: string,
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < minimum || resolved > maximum) {
    throw new RangeError(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  return resolved;
}

function getEndpoint(baseUrl: string, apiVersion: ApiVersion): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch (error) {
    throw new TypeError("baseUrl must be an absolute HTTP or HTTPS URL.", { cause: error });
  }

  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new TypeError("baseUrl must be an HTTP or HTTPS URL without credentials, query, or fragment.");
  }

  const prefix = url.pathname.replace(/\/+$/, "");
  url.pathname = `${prefix}/api/${apiVersion}/logs`;
  return url.toString();
}

function randomHex(bytesLength = 16): string {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi?.getRandomValues) {
    throw new Error("Secure random IDs are unavailable in this runtime.");
  }

  const bytes = new Uint8Array(bytesLength);
  cryptoApi.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function newId(prefix: string): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi?.randomUUID) {
    return `${prefix}${cryptoApi.randomUUID().replace(/-/g, "")}`;
  }
  return `${prefix}${randomHex()}`;
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeTimestamp(value: string | undefined): string {
  const date = value === undefined ? new Date() : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new TypeError("Event timestamp must be a valid ISO-8601 date.");
  }
  return date.toISOString();
}

function retryAfterMs(response: Response | undefined, now: number): number | undefined {
  const value = response?.headers.get("retry-after");
  if (!value) return undefined;

  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);

  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

function shouldRetryStatus(status: number): boolean {
  return RETRYABLE_STATUSES.has(status);
}

async function shouldRetryResponse(response: Response): Promise<boolean> {
  if (!shouldRetryStatus(response.status)) return false;
  if (response.status !== 429) return true;

  try {
    const body: unknown = await response.clone().json();
    if (
      isRecord(body) &&
      isRecord(body.error) &&
      body.error.code === "BROWSER_DAILY_QUOTA_EXCEEDED"
    ) {
      return false;
    }
  } catch {
    return true;
  }

  return true;
}

export class Transport {
  private readonly config: LoggedConfig;
  private readonly apiVersion: ApiVersion;
  private readonly endpoint: string;
  private readonly maxBatchSize: number;
  private readonly maxBatchBytes: number;
  private readonly flushIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly fetcher: typeof fetch;
  private queue: LogPayload[] = [];
  private pendingBatch?: SerializedBatch;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private flushPromise?: Promise<void>;
  private closePromise?: Promise<void>;
  private closing = false;
  private closed = false;

  constructor(config: LoggedConfig, fetcher: typeof fetch = globalThis.fetch) {
    this.config = config;
    const usesBrowserCredential = config.apiKey.startsWith("lgbr_");
    this.apiVersion = config.apiVersion ?? (usesBrowserCredential ? "v2" : "v1");
    if (this.apiVersion !== "v1" && this.apiVersion !== "v2") {
      throw new TypeError("apiVersion must be 'v1' or 'v2'.");
    }
    if (usesBrowserCredential && this.apiVersion !== "v2") {
      throw new Error("Restricted browser credentials require apiVersion 'v2'.");
    }
    if (this.apiVersion === "v2" && typeof window !== "undefined" && !usesBrowserCredential) {
      throw new Error("V2 browser ingestion requires a restricted browser credential.");
    }

    this.endpoint = getEndpoint(config.baseUrl ?? DEFAULT_BASE_URL, this.apiVersion);
    this.maxBatchSize = integerOption(
      "maxBatchSize",
      config.maxBatchSize,
      MAX_EVENTS_PER_REQUEST,
      1,
      MAX_EVENTS_PER_REQUEST,
    );
    this.maxBatchBytes = integerOption(
      "maxBatchBytes",
      config.maxBatchBytes,
      MAX_REQUEST_BYTES,
      1,
      MAX_REQUEST_BYTES,
    );
    this.flushIntervalMs = integerOption(
      "flushIntervalMs",
      config.flushIntervalMs,
      DEFAULT_FLUSH_INTERVAL_MS,
      0,
    );
    this.timeoutMs = integerOption("timeoutMs", config.timeoutMs, DEFAULT_TIMEOUT_MS, 1);
    this.maxRetries = integerOption("maxRetries", config.maxRetries, DEFAULT_MAX_RETRIES, 0, 10);
    this.retryBaseDelayMs = integerOption(
      "retryBaseDelayMs",
      config.retryBaseDelayMs,
      DEFAULT_RETRY_BASE_DELAY_MS,
      0,
    );
    this.maxRetryDelayMs = integerOption(
      "maxRetryDelayMs",
      config.maxRetryDelayMs,
      DEFAULT_MAX_RETRY_DELAY_MS,
      0,
    );
    if (typeof fetcher !== "function") {
      throw new Error("This runtime does not provide fetch().");
    }
    this.fetcher = fetcher;
  }

  send(payload: LogPayload): void {
    if (this.closed || this.closing) {
      throw new Error("Cannot send logs after the SDK has started closing.");
    }

    const event = this.prepareEvent(redactLogPayload(payload));
    const singleEventBody = this.serializeEvents([event]);
    if (utf8ByteLength(singleEventBody) > this.maxBatchBytes) {
      throw new RangeError(`A single log event exceeds maxBatchBytes (${this.maxBatchBytes}).`);
    }

    this.queue.push(event);
    if (this.queue.length >= this.maxBatchSize) {
      this.triggerFlush();
      return;
    }

    if (utf8ByteLength(this.serializeEvents(this.queue)) >= this.maxBatchBytes) {
      this.triggerFlush();
      return;
    }

    this.scheduleFlush();
  }

  flush(): Promise<void> {
    this.clearFlushTimer();
    if (this.closed) return Promise.resolve();

    if (this.flushPromise) {
      const activeFlush = this.flushPromise;
      return activeFlush.then(() => (
        this.pendingBatch || this.queue.length > 0 ? this.flush() : undefined
      ));
    }

    const operation = this.drain();
    this.flushPromise = operation;
    const clearPromise = () => {
      if (this.flushPromise === operation) this.flushPromise = undefined;
    };
    void operation.then(clearPromise, clearPromise);
    return operation;
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.closePromise) return this.closePromise;

    this.closing = true;
    this.clearFlushTimer();
    const operation = this.flush().then(() => {
      this.closed = true;
    });
    this.closePromise = operation;

    const clearPromise = () => {
      if (this.closePromise === operation) this.closePromise = undefined;
      if (!this.closed) this.closing = false;
    };
    void operation.then(clearPromise, clearPromise);
    return operation;
  }

  private prepareEvent(payload: LogPayload): LogPayload {
    if (this.apiVersion === "v1") {
      return {
        ...payload,
        environment: payload.environment ?? this.config.environment,
      };
    }

    const {
      browser,
      device,
      os,
      userAgent,
      timestamp,
      eventId,
      source,
      environment,
      contexts,
      ...event
    } = payload;
    const normalizedContexts: Record<string, unknown> = { ...(contexts ?? {}) };
    const browserContext = { browser, device, os, userAgent };
    if (Object.values(browserContext).some((value) => value !== undefined)) {
      const existingBrowserContext = normalizedContexts.browser;
      normalizedContexts.browser = {
        ...(isRecord(existingBrowserContext) ? existingBrowserContext : {}),
        ...Object.fromEntries(
          Object.entries(browserContext).filter(([, value]) => value !== undefined),
        ),
      };
    }

    return {
      ...event,
      eventId: eventId ?? newId("evt_"),
      timestamp: normalizeTimestamp(timestamp),
      environment: environment ?? this.config.environment,
      source: source ?? (typeof window === "undefined" ? "server" : "client"),
      ...(Object.keys(normalizedContexts).length > 0 ? { contexts: normalizedContexts } : {}),
    };
  }

  private serializeEvents(events: LogPayload[]): string {
    try {
      return JSON.stringify(this.apiVersion === "v2" ? { events } : { logs: events });
    } catch (error) {
      throw new TypeError("Log event contains values that cannot be serialized as JSON.", { cause: error });
    }
  }

  private buildBatch(): SerializedBatch | undefined {
    if (this.queue.length === 0) return undefined;

    const events: LogPayload[] = [];
    while (this.queue.length > 0 && events.length < this.maxBatchSize) {
      const next = this.queue[0];
      const candidate = [...events, next];
      if (utf8ByteLength(this.serializeEvents(candidate)) > this.maxBatchBytes) {
        if (events.length === 0) {
          throw new RangeError(`A single log event exceeds maxBatchBytes (${this.maxBatchBytes}).`);
        }
        break;
      }
      events.push(this.queue.shift()!);
    }

    return {
      body: this.serializeEvents(events),
      ...(this.apiVersion === "v2" ? { idempotencyKey: newId("req_") } : {}),
    };
  }

  private async drain(): Promise<void> {
    const permanentFailures: Error[] = [];
    while (this.pendingBatch || this.queue.length > 0) {
      const batch = this.pendingBatch ?? this.buildBatch();
      if (!batch) break;
      this.pendingBatch = undefined;

      try {
        await this.sendBatch(batch);
      } catch (error) {
        if (error instanceof DeliveryError && !error.retainBatch) {
          permanentFailures.push(error);
          continue;
        }
        this.pendingBatch = batch;
        if (permanentFailures.length > 0) {
          throw new AggregateError(
            [...permanentFailures, error],
            "One or more log batches could not be delivered.",
          );
        }
        throw error;
      }
    }

    if (permanentFailures.length === 1) throw permanentFailures[0];
    if (permanentFailures.length > 1) {
      throw new AggregateError(permanentFailures, "One or more log batches were rejected.");
    }
  }

  private async sendBatch(batch: SerializedBatch): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      let response: Response | undefined;
      let failure: unknown;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        response = await this.fetcher(this.endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${this.config.apiKey}`,
            ...(this.apiVersion === "v2"
              ? {
                  "Idempotency-Key": batch.idempotencyKey!,
                  "X-Logged-SDK": SDK_NAME,
                  "X-Logged-SDK-Version": SDK_VERSION,
                }
              : {}),
          },
          body: batch.body,
          signal: controller.signal,
        });
      } catch (error) {
        failure = error;
      } finally {
        clearTimeout(timeout);
      }

      if (response?.ok) {
        if (this.apiVersion === "v1") return;
        try {
          const result: unknown = await response.json();
          if (!isRecord(result) || result.success !== true || !Array.isArray(result.rejectedEvents)) {
            throw new Error("The v2 API returned an invalid success response.");
          }
          for (const rejected of result.rejectedEvents) {
            if (!isRecord(rejected)) continue;
            const error = isRecord(rejected.error) ? rejected.error : {};
            this.reportError(new Error(
              `Logged rejected v2 event at index ${String(rejected.index)}: ${String(error.code ?? "INVALID_EVENT")} - ${String(error.message ?? "Event validation failed.")}`,
            ));
          }
          return;
        } catch (error) {
          failure = new Error("The v2 API response could not be read; retrying with the same idempotency key.", {
            cause: error,
          });
        }
      }

      const retryable = failure !== undefined || (response !== undefined && await shouldRetryResponse(response));
      if (!retryable) {
        throw new DeliveryError(
          `Logged API returned ${response?.status ?? "no response"}${response?.statusText ? ` ${response.statusText}` : ""}.`,
          false,
        );
      }
      if (attempt >= this.maxRetries) {
        throw new DeliveryError(
          `Failed to send logs after ${attempt + 1} attempt(s).`,
          true,
          failure,
        );
      }

      const serverDelay = retryAfterMs(response, Date.now());
      const exponentialDelay = this.retryBaseDelayMs * (2 ** attempt);
      await this.sleep(Math.min(this.maxRetryDelayMs, serverDelay ?? exponentialDelay));
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.queue.length === 0 || this.closed || this.closing) return;
    if (this.flushIntervalMs === 0) {
      this.triggerFlush();
      return;
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush().catch((error: unknown) => this.reportError(error));
    }, this.flushIntervalMs);
  }

  private triggerFlush(): void {
    this.clearFlushTimer();
    void this.flush().catch((error: unknown) => this.reportError(error));
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
  }

  private reportError(error: unknown): void {
    const normalized = error instanceof Error ? error : new Error(String(error));
    if (!this.config.onError) {
      console.error("[Logged SDK] Failed to send queued logs:", normalized);
      return;
    }

    try {
      this.config.onError(normalized);
    } catch (callbackError) {
      console.error("[Logged SDK] onError callback failed:", callbackError);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
