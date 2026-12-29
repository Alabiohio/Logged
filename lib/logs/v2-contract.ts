export const V2_LOG_LEVELS = ["log", "debug", "info", "success", "warn", "error"] as const;
export const V2_ENVIRONMENTS = ["development", "staging", "production"] as const;

export interface V2EventInput {
    eventId?: string;
    level: (typeof V2_LOG_LEVELS)[number];
    message: string;
    timestamp?: string;
    environment?: (typeof V2_ENVIRONMENTS)[number] | null;
    source?: string | null;
    metadata?: Record<string, unknown> | null;
    tags?: Record<string, unknown> | null;
    contexts?: Record<string, unknown> | null;
    url?: string | null;
    pathname?: string | null;
    stack?: string | null;
    release?: string | null;
    serverName?: string | null;
    traceId?: string | null;
    spanId?: string | null;
    transaction?: string | null;
    exception?: Record<string, unknown> | null;
}

export interface V2QueuedEvent extends Omit<V2EventInput, "environment" | "source" | "timestamp"> {
    eventId: string;
    timestamp: string;
    environment: string | null;
    source: string | null;
    logId: string;
    projectId: string;
    userId: string;
    receivedAt: string;
    userAgent: string | null;
    ipAddress: string | null;
}

export interface V2RejectedEvent {
    index: number;
    error: {
        code: string;
        message: string;
    };
}

export interface V2ValidationResult {
    isBatch: boolean;
    events: V2EventInput[];
    eventIndexes: number[];
    rejected: V2RejectedEvent[];
    error?: {
        code: string;
        message: string;
    };
}

const MAX_EVENTS = 100;
const MAX_MESSAGE_BYTES = 10 * 1024;
const MAX_STACK_BYTES = 50 * 1024;
const MAX_METADATA_BYTES = 50 * 1024;
const MAX_TAGS_BYTES = 16 * 1024;
const MAX_CONTEXTS_BYTES = 16 * 1024;
const MAX_EXCEPTION_BYTES = 50 * 1024;
const MAX_URL_BYTES = 2048;
const MAX_SOURCE_BYTES = 64;
const MAX_SHORT_STRING_BYTES = 256;
const MAX_EVENT_ID_BYTES = 128;
const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

function byteLength(value: string): number {
    return new TextEncoder().encode(value).length;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidTimestamp(value: string): boolean {
    const match = ISO_TIMESTAMP.exec(value);
    if (!match) return false;
    const [, yearText, monthText, dayText, hourText, minuteText, secondText, , offsetHourText, offsetMinuteText] = match;
    const year = Number(yearText);
    const month = Number(monthText);
    const day = Number(dayText);
    const hour = Number(hourText);
    const minute = Number(minuteText);
    const second = Number(secondText);
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    if (
        month < 1 || month > 12 || day < 1 || day > daysInMonth ||
        hour > 23 || minute > 59 || second > 59
    ) return false;
    if (offsetHourText && (Number(offsetHourText) > 23 || Number(offsetMinuteText) > 59)) return false;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed <= Date.now() + 5 * 60 * 1000;
}

function fieldError(code: string, field: string, detail: string): V2RejectedEvent["error"] {
    return { code, message: `Field '${field}' ${detail}` };
}

function validateEvent(value: unknown, receiveTime: string):
    | { valid: true; event: V2EventInput }
    | { valid: false; error: V2RejectedEvent["error"] } {
    if (!isRecord(value)) {
        return { valid: false, error: { code: "INVALID_EVENT", message: "Event must be a JSON object." } };
    }

    if (typeof value.level !== "string" || !(V2_LOG_LEVELS as readonly string[]).includes(value.level)) {
        return { valid: false, error: fieldError("INVALID_LOG_LEVEL", "level", "must be one of log, debug, info, success, warn, or error.") };
    }
    if (typeof value.message !== "string" || value.message.length === 0) {
        return { valid: false, error: fieldError("INVALID_MESSAGE", "message", "must be a non-empty string.") };
    }
    if (byteLength(value.message) > MAX_MESSAGE_BYTES) {
        return { valid: false, error: fieldError("FIELD_TOO_LARGE", "message", "exceeds the 10 KB UTF-8 limit.") };
    }

    if (value.eventId !== undefined && (
        typeof value.eventId !== "string" ||
        byteLength(value.eventId) === 0 ||
        byteLength(value.eventId) > MAX_EVENT_ID_BYTES
    )) {
        return { valid: false, error: fieldError("INVALID_EVENT_ID", "eventId", "must be a non-empty string of at most 128 UTF-8 bytes.") };
    }

    if (value.timestamp !== undefined && (
        typeof value.timestamp !== "string" || !isValidTimestamp(value.timestamp)
    )) {
        return { valid: false, error: fieldError("INVALID_TIMESTAMP", "timestamp", "must be a valid ISO-8601 timestamp no more than 5 minutes in the future.") };
    }

    if (value.environment !== undefined && value.environment !== null && (
        typeof value.environment !== "string" ||
        !(V2_ENVIRONMENTS as readonly string[]).includes(value.environment)
    )) {
        return { valid: false, error: fieldError("INVALID_ENVIRONMENT", "environment", "must be development, staging, or production.") };
    }

    const stringFields: Array<[string, number]> = [
        ["source", MAX_SOURCE_BYTES],
        ["url", MAX_URL_BYTES],
        ["pathname", MAX_URL_BYTES],
        ["stack", MAX_STACK_BYTES],
        ["release", MAX_SHORT_STRING_BYTES],
        ["serverName", MAX_SHORT_STRING_BYTES],
        ["traceId", MAX_SHORT_STRING_BYTES],
        ["spanId", MAX_SHORT_STRING_BYTES],
        ["transaction", MAX_SHORT_STRING_BYTES],
    ];
    for (const [field, maxBytes] of stringFields) {
        const fieldValue = value[field];
        if (fieldValue !== undefined && fieldValue !== null) {
            if (typeof fieldValue !== "string") {
                return { valid: false, error: fieldError("INVALID_FIELD", field, "must be a string.") };
            }
            if (byteLength(fieldValue) > maxBytes) {
                return { valid: false, error: fieldError("FIELD_TOO_LARGE", field, `exceeds the ${maxBytes} byte UTF-8 limit.`) };
            }
        }
    }

    const objectFields: Array<[string, number]> = [
        ["metadata", MAX_METADATA_BYTES],
        ["tags", MAX_TAGS_BYTES],
        ["contexts", MAX_CONTEXTS_BYTES],
        ["exception", MAX_EXCEPTION_BYTES],
    ];
    for (const [field, maxBytes] of objectFields) {
        const fieldValue = value[field];
        if (fieldValue !== undefined && fieldValue !== null) {
            if (!isRecord(fieldValue)) {
                return { valid: false, error: fieldError("INVALID_FIELD", field, "must be a JSON object.") };
            }
            if (byteLength(JSON.stringify(fieldValue)) > maxBytes) {
                return { valid: false, error: fieldError("FIELD_TOO_LARGE", field, `exceeds the ${maxBytes} byte serialized UTF-8 limit.`) };
            }
        }
    }

    const timestamp = typeof value.timestamp === "string"
        ? new Date(value.timestamp).toISOString()
        : receiveTime;

    return {
        valid: true,
        event: {
            eventId: typeof value.eventId === "string" ? value.eventId : undefined,
            level: value.level as V2EventInput["level"],
            message: value.message,
            timestamp,
            environment: value.environment as V2EventInput["environment"],
            source: value.source as string | null | undefined,
            metadata: value.metadata as Record<string, unknown> | null | undefined,
            tags: value.tags as Record<string, unknown> | null | undefined,
            contexts: value.contexts as Record<string, unknown> | null | undefined,
            url: value.url as string | null | undefined,
            pathname: value.pathname as string | null | undefined,
            stack: value.stack as string | null | undefined,
            release: value.release as string | null | undefined,
            serverName: value.serverName as string | null | undefined,
            traceId: value.traceId as string | null | undefined,
            spanId: value.spanId as string | null | undefined,
            transaction: value.transaction as string | null | undefined,
            exception: value.exception as Record<string, unknown> | null | undefined,
        },
    };
}

export function validateV2Request(value: unknown, receiveTime = new Date().toISOString()): V2ValidationResult {
    if (!isRecord(value)) {
        return {
            isBatch: false,
            events: [],
            eventIndexes: [],
            rejected: [],
            error: { code: "INVALID_JSON", message: "Request body must be a JSON object." },
        };
    }

    if (Object.hasOwn(value, "events") && !Array.isArray(value.events)) {
        return {
            isBatch: true,
            events: [],
            eventIndexes: [],
            rejected: [],
            error: { code: "INVALID_BATCH", message: "Field 'events' must be an array." },
        };
    }

    const isBatch = Array.isArray(value.events);
    const values = isBatch ? value.events as unknown[] : [value];
    if (isBatch && (values.length < 1 || values.length > MAX_EVENTS)) {
        return {
            isBatch: true,
            events: [],
            eventIndexes: [],
            rejected: [],
            error: { code: "INVALID_BATCH_SIZE", message: "Batch must contain between 1 and 100 events." },
        };
    }

    const events: V2EventInput[] = [];
    const eventIndexes: number[] = [];
    const rejected: V2RejectedEvent[] = [];
    for (let index = 0; index < values.length; index += 1) {
        const result = validateEvent(values[index], receiveTime);
        if (result.valid) {
            events.push(result.event);
            eventIndexes.push(index);
        }
        else rejected.push({ index, error: result.error });
    }

    if (!isBatch && rejected.length > 0) {
        return { isBatch: false, events, eventIndexes, rejected, error: rejected[0].error };
    }
    if (isBatch && events.length === 0) {
        return {
            isBatch: true,
            events,
            eventIndexes,
            rejected,
            error: { code: "INVALID_LOG", message: "Every event in the batch failed validation." },
        };
    }
    return { isBatch, events, eventIndexes, rejected };
}
