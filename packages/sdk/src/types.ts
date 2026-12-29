export type LogLevel =
  | "log"
  | "info"
  | "success"
  | "warn"
  | "error"
  | "debug";

export type TableData = Record<string, unknown> | Array<Record<string, unknown>> | unknown[];

export interface LogMetadata {
  [key: string]: unknown;
}

export interface LogPayload {
  level: LogLevel;
  message: string;
  eventId?: string;
  timestamp?: string;
  metadata?: LogMetadata;
  environment?: string;
  source?: string;
  stack?: string;
  url?: string;
  pathname?: string;
  tags?: Record<string, unknown> | null;
  contexts?: Record<string, unknown> | null;
  release?: string;
  serverName?: string;
  traceId?: string;
  spanId?: string;
  transaction?: string;
  exception?: Record<string, unknown> | null;

  browser?: string;
  device?: string;
  os?: string;
  userAgent?: string;
}

export type ApiVersion = "v1" | "v2";

export interface LoggedConfig {
  apiKey: string;
  environment?: string;
  debug?: boolean;
  baseUrl?: string;
  apiVersion?: ApiVersion;
  maxBatchSize?: number;
  maxBatchBytes?: number;
  flushIntervalMs?: number;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  maxRetryDelayMs?: number;
  onError?: (error: Error) => void;
}
