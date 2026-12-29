import crypto from "crypto";
import { and, eq, inArray, isNull, lte } from "drizzle-orm";
import { db } from "@/lib/db";
import {
    browserIngestionCredentials,
    logs,
    v2EventReservations,
    v2IdempotencyReservations,
    v2IngestionBatches,
} from "@/db/schema";
import { canAcceptLog } from "@/lib/billing/entitlements";
import { redactValue } from "./redact";
import type { V2EventInput, V2QueuedEvent, V2RejectedEvent, V2ValidationResult } from "./v2-contract";

export const V2_ENDPOINT = "/api/v2/logs";
const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;

class V2QuotaExceeded extends Error {
    constructor(readonly reason: string, readonly retryAfter?: number) {
        super(reason);
    }
}

class V2BrowserCredentialDenied extends Error {}

export interface V2EventResult {
    index: number;
    id: string;
    eventId: string;
    accepted: true;
    duplicate: boolean;
}

export interface V2SingleSuccess {
    success: true;
    id: string;
    eventId: string;
    accepted: true;
    duplicate: boolean;
    requestId: string;
}

export interface V2BatchSuccess {
    success: true;
    accepted: number;
    queued: number;
    rejected: number;
    rejectedEvents: Array<V2RejectedEvent & { error: V2RejectedEvent["error"] & { requestId: string } }>;
    events: V2EventResult[];
    requestId: string;
}

export type V2SuccessResponse = V2SingleSuccess | V2BatchSuccess;

export type ExistingIdempotencyResult =
    | { kind: "none" }
    | { kind: "conflict" }
    | { kind: "replay"; response: V2SuccessResponse };

export type AcceptV2Result =
    | { kind: "accepted"; response: V2SuccessResponse; replayed: boolean }
    | { kind: "conflict" }
    | { kind: "quota"; reason: string; retryAfter?: number }
    | { kind: "credential" };

export async function findV2Idempotency(
    projectId: string,
    key: string,
    bodyHash: string
): Promise<ExistingIdempotencyResult> {
    const [existing] = await db
        .select({
            bodyHash: v2IdempotencyReservations.bodyHash,
            response: v2IdempotencyReservations.response,
            expiresAt: v2IdempotencyReservations.expiresAt,
        })
        .from(v2IdempotencyReservations)
        .where(and(
            eq(v2IdempotencyReservations.projectId, projectId),
            eq(v2IdempotencyReservations.endpoint, V2_ENDPOINT),
            eq(v2IdempotencyReservations.idempotencyKey, key)
        ))
        .limit(1);

    if (!existing) return { kind: "none" };
    if (existing.expiresAt <= new Date()) return { kind: "none" };
    if (existing.bodyHash !== bodyHash) return { kind: "conflict" };
    return { kind: "replay", response: existing.response as V2SuccessResponse };
}

export async function acceptV2Request(input: {
    projectId: string;
    userId: string;
    apiKeyId: string | null;
    browserCredentialId?: string;
    browserCredentialHash?: string;
    browserOrigin?: string;
    requestId: string;
    bodyHash: string;
    idempotencyKey?: string;
    validation: V2ValidationResult;
    receivedAt: Date;
    environment: string;
    userAgent: string | null;
    ipAddress: string | null;
}): Promise<AcceptV2Result> {
    const validEvents = input.validation.events;
    const eventIndexes = input.validation.eventIndexes;
    const receiveTimestamp = input.receivedAt.toISOString();
    const requests = validEvents.map((event, index) => {
        const redacted = redactValue(event) as V2EventInput;
        const eventId = redacted.eventId ?? `evt_${crypto.randomUUID().replace(/-/g, "")}`;
        return {
            index: eventIndexes[index],
            event: { ...redacted, eventId, timestamp: redacted.timestamp ?? receiveTimestamp },
            logId: `log_${crypto.randomUUID().replace(/-/g, "")}`,
        };
    });

    try {
        return await db.transaction(async (tx): Promise<AcceptV2Result> => {
        let browserCredential: typeof browserIngestionCredentials.$inferSelect | undefined;
        let authenticatedBrowserCredentialHash: string | undefined;
        if (input.browserCredentialId) {
            const browserCredentialHash = input.browserCredentialHash;
            const browserOrigin = input.browserOrigin;
            if (!browserCredentialHash || !browserOrigin) {
                throw new V2BrowserCredentialDenied();
            }
            authenticatedBrowserCredentialHash = browserCredentialHash;

            const [currentCredential] = await tx
                .select()
                .from(browserIngestionCredentials)
                .where(eq(browserIngestionCredentials.id, input.browserCredentialId))
                .for("update")
                .limit(1);

            if (
                !currentCredential ||
                currentCredential.revokedAt ||
                currentCredential.keyHash !== browserCredentialHash ||
                currentCredential.projectId !== input.projectId ||
                currentCredential.environment !== input.environment ||
                !currentCredential.allowedOrigins.includes(browserOrigin)
            ) {
                throw new V2BrowserCredentialDenied();
            }
            browserCredential = currentCredential;
        }

        let ownsIdempotencyReservation = false;
        if (input.idempotencyKey) {
            await tx
                .delete(v2IdempotencyReservations)
                .where(and(
                    eq(v2IdempotencyReservations.projectId, input.projectId),
                    eq(v2IdempotencyReservations.endpoint, V2_ENDPOINT),
                    eq(v2IdempotencyReservations.idempotencyKey, input.idempotencyKey),
                    lte(v2IdempotencyReservations.expiresAt, input.receivedAt)
                ));
            const inserted = await tx
                .insert(v2IdempotencyReservations)
                .values({
                    id: `idem_${crypto.randomUUID().replace(/-/g, "")}`,
                    projectId: input.projectId,
                    endpoint: V2_ENDPOINT,
                    idempotencyKey: input.idempotencyKey,
                    bodyHash: input.bodyHash,
                    response: {},
                    createdAt: input.receivedAt,
                    expiresAt: new Date(input.receivedAt.getTime() + IDEMPOTENCY_RETENTION_MS),
                })
                .onConflictDoNothing({
                    target: [
                        v2IdempotencyReservations.projectId,
                        v2IdempotencyReservations.endpoint,
                        v2IdempotencyReservations.idempotencyKey,
                    ],
                })
                .returning({ id: v2IdempotencyReservations.id });

            ownsIdempotencyReservation = inserted.length > 0;
            if (!ownsIdempotencyReservation) {
                const [existing] = await tx
                    .select({
                        bodyHash: v2IdempotencyReservations.bodyHash,
                        response: v2IdempotencyReservations.response,
                    })
                    .from(v2IdempotencyReservations)
                    .where(and(
                        eq(v2IdempotencyReservations.projectId, input.projectId),
                        eq(v2IdempotencyReservations.endpoint, V2_ENDPOINT),
                        eq(v2IdempotencyReservations.idempotencyKey, input.idempotencyKey)
                    ))
                    .limit(1);

                if (!existing) throw new Error("Idempotency reservation conflict disappeared.");
                if (existing.bodyHash !== input.bodyHash) return { kind: "conflict" };
                return {
                    kind: "accepted",
                    response: existing.response as V2SuccessResponse,
                    replayed: true,
                };
            }
        }

        const uniqueRequests = new Map<string, typeof requests[number]>();
        for (const request of requests) {
            if (!uniqueRequests.has(request.event.eventId)) {
                uniqueRequests.set(request.event.eventId, request);
            }
        }
        const uniqueCandidates = [...uniqueRequests.values()];

        const reserved = uniqueCandidates.length === 0
            ? []
            : await tx
                .insert(v2EventReservations)
                .values(uniqueCandidates.map((request) => ({
                    id: `evr_${crypto.randomUUID().replace(/-/g, "")}`,
                    projectId: input.projectId,
                    eventId: request.event.eventId,
                    logId: request.logId,
                    status: "queued",
                    createdAt: input.receivedAt,
                })))
                .onConflictDoNothing({
                    target: [v2EventReservations.projectId, v2EventReservations.eventId],
                })
                .returning({
                    eventId: v2EventReservations.eventId,
                    logId: v2EventReservations.logId,
                });

        const reservedIds = new Set(reserved.map((row) => row.eventId));
        const existingReservations = uniqueCandidates.length === 0
            ? []
            : await tx
                .select({
                    eventId: v2EventReservations.eventId,
                    logId: v2EventReservations.logId,
                })
                .from(v2EventReservations)
                .where(and(
                    eq(v2EventReservations.projectId, input.projectId),
                    inArray(v2EventReservations.eventId, uniqueCandidates.map((request) => request.event.eventId))
                ));
        const logIdByEventId = new Map(existingReservations.map((row) => [row.eventId, row.logId]));

        if (reserved.length > 0) {
            const entitlement = await canAcceptLog(input.userId, reserved.length);
            if (!entitlement.allowed) {
                throw new V2QuotaExceeded(entitlement.reason ?? "LIMIT_REACHED");
            }

            if (browserCredential) {
                if (!authenticatedBrowserCredentialHash) {
                    throw new V2BrowserCredentialDenied();
                }
                const dailyWindowExpired =
                    browserCredential.dailyWindowStartedAt.getTime() <= input.receivedAt.getTime() - 24 * 60 * 60 * 1000;
                const dailyEventCount = dailyWindowExpired ? 0 : browserCredential.dailyEventCount;
                if (dailyEventCount + reserved.length > browserCredential.dailyEventLimit) {
                    const resetAt = browserCredential.dailyWindowStartedAt.getTime() + 24 * 60 * 60 * 1000;
                    const retryAfter = Math.max(
                        1,
                        Math.ceil((resetAt - input.receivedAt.getTime()) / 1000)
                    );
                    throw new V2QuotaExceeded("BROWSER_DAILY_QUOTA_EXCEEDED", retryAfter);
                }

                await tx
                    .update(browserIngestionCredentials)
                    .set({
                        dailyWindowStartedAt: dailyWindowExpired
                            ? input.receivedAt
                            : browserCredential.dailyWindowStartedAt,
                        dailyEventCount: dailyEventCount + reserved.length,
                        updatedAt: input.receivedAt,
                    })
                    .where(and(
                        eq(browserIngestionCredentials.id, browserCredential.id),
                        eq(browserIngestionCredentials.keyHash, authenticatedBrowserCredentialHash),
                        isNull(browserIngestionCredentials.revokedAt)
                    ));
            }
        }

        const batchId = reserved.length > 0
            ? `batch_${crypto.randomUUID().replace(/-/g, "")}`
            : null;
        const queuedEvents: V2QueuedEvent[] = uniqueCandidates
            .filter((request) => reservedIds.has(request.event.eventId))
            .map((request) => ({
                ...request.event,
                eventId: request.event.eventId,
                logId: request.logId,
                projectId: input.projectId,
                userId: input.userId,
                environment: browserCredential
                    ? input.environment
                    : request.event.environment ?? input.environment,
                source: browserCredential
                    ? "client"
                    : request.event.source ?? "server",
                receivedAt: receiveTimestamp,
                userAgent: input.userAgent,
                ipAddress: input.ipAddress,
            }));

        if (batchId) {
            await tx.insert(v2IngestionBatches).values({
                id: batchId,
                projectId: input.projectId,
                userId: input.userId,
                apiKeyId: input.apiKeyId,
                browserCredentialId: input.browserCredentialId ?? null,
                requestId: input.requestId,
                bodyHash: input.bodyHash,
                payload: queuedEvents,
                acceptedCount: queuedEvents.length,
                status: "queued",
                attempts: 0,
                receivedAt: input.receivedAt,
                enqueuedAt: input.receivedAt,
                availableAt: input.receivedAt,
            });
            await tx
                .update(v2EventReservations)
                .set({ batchId })
                .where(and(
                    eq(v2EventReservations.projectId, input.projectId),
                    inArray(v2EventReservations.eventId, queuedEvents.map((event) => event.eventId))
                ));
        }

        const events: V2EventResult[] = requests.map((request) => {
            const wasReserved = reservedIds.has(request.event.eventId);
            return {
                index: request.index,
                id: wasReserved ? request.logId : logIdByEventId.get(request.event.eventId) ?? request.logId,
                eventId: request.event.eventId,
                accepted: true,
                duplicate: !wasReserved || uniqueRequests.get(request.event.eventId)?.index !== request.index,
            };
        });

        let response: V2SuccessResponse;
        if (input.validation.isBatch) {
            response = {
                success: true,
                accepted: events.length,
                queued: queuedEvents.length,
                rejected: input.validation.rejected.length,
                rejectedEvents: input.validation.rejected.map((item) => ({
                    ...item,
                    error: { ...item.error, requestId: input.requestId },
                })),
                events,
                requestId: input.requestId,
            };
        } else {
            const event = events[0];
            if (!event) throw new Error("Single event validation produced no event result.");
            response = {
                success: true,
                id: event.id,
                eventId: event.eventId,
                accepted: true,
                duplicate: event.duplicate,
                requestId: input.requestId,
            };
        }

        if (input.idempotencyKey && ownsIdempotencyReservation) {
            await tx
                .update(v2IdempotencyReservations)
                .set({ response })
                .where(and(
                    eq(v2IdempotencyReservations.projectId, input.projectId),
                    eq(v2IdempotencyReservations.endpoint, V2_ENDPOINT),
                    eq(v2IdempotencyReservations.idempotencyKey, input.idempotencyKey)
                ));
        }

        return { kind: "accepted", response, replayed: false };
        });
    } catch (error) {
        if (error instanceof V2BrowserCredentialDenied) {
            return { kind: "credential" };
        }
        if (error instanceof V2QuotaExceeded) {
            return { kind: "quota", reason: error.reason, retryAfter: error.retryAfter };
        }
        throw error;
    }
}

export function bodyHash(bytes: Uint8Array): string {
    return crypto.createHash("sha256").update(bytes).digest("hex");
}

export function toV2LogRecord(event: V2QueuedEvent) {
    return {
        id: event.logId,
        projectId: event.projectId,
        eventId: event.eventId,
        level: event.level,
        message: event.message,
        metadata: event.metadata ? JSON.stringify(event.metadata) : null,
        tags: event.tags ? JSON.stringify(event.tags) : null,
        contexts: event.contexts ? JSON.stringify(event.contexts) : null,
        environment: event.environment ?? null,
        source: event.source ?? null,
        url: event.url ?? null,
        pathname: event.pathname ?? null,
        userAgent: event.userAgent,
        ipAddress: event.ipAddress,
        stack: event.stack ?? null,
        timestamp: new Date(event.timestamp),
        release: event.release ?? null,
        serverName: event.serverName ?? null,
        traceId: event.traceId ?? null,
        spanId: event.spanId ?? null,
        transaction: event.transaction ?? null,
        exception: event.exception ? JSON.stringify(event.exception) : null,
    };
}
