import crypto from "crypto";
import { type NextRequest, NextResponse } from "next/server";
import { hashApiKey } from "@/lib/auth/api-key";
import { authenticateApiKeyCached } from "@/lib/auth/api-key-cache";
import {
    authenticateBrowserCredential,
    BROWSER_CREDENTIAL_PREFIX,
    isBrowserOriginAllowed,
    normalizeBrowserOrigin,
    recordBrowserCredentialRequest,
} from "@/lib/auth/browser-credential";
import { browserIngestionCredentials, projects as projectsTable } from "@/db/schema";
import { checkRateLimit, rateLimitHeaders, type RateLimitResult } from "@/lib/rate-limit";
import {
    acceptV2Request,
    bodyHash,
    findV2Idempotency,
} from "@/lib/logs/v2-ingestion";
import { validateV2Request } from "@/lib/logs/v2-contract";

export const runtime = "nodejs";

const MAX_BODY_BYTES = 256 * 1024;
const MAX_IDEMPOTENCY_KEY_BYTES = 128;
const ALLOWED_ORIGIN = process.env.ALLOWED_LOG_ORIGINS ?? "*";

function corsHeaders(origin: string | null = ALLOWED_ORIGIN): Record<string, string> {
    const headers: Record<string, string> = {
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, Idempotency-Key, X-Logged-SDK, X-Logged-SDK-Version",
        "Access-Control-Expose-Headers": "X-Request-ID, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After",
        "Vary": "Origin",
    };
    if (origin) headers["Access-Control-Allow-Origin"] = origin;
    return headers;
}

function errorResponse(
    status: number,
    code: string,
    message: string,
    requestId: string,
    extraHeaders: Record<string, string> = {},
    corsOrigin: string | null = ALLOWED_ORIGIN
) {
    return NextResponse.json(
        { success: false, error: { code, message, requestId } },
        {
            status,
            headers: {
                ...corsHeaders(corsOrigin),
                "X-Request-ID": requestId,
                ...extraHeaders,
            },
        }
    );
}

async function readBoundedBody(request: Request): Promise<Uint8Array | null> {
    const contentLength = request.headers.get("content-length");
    if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > MAX_BODY_BYTES) {
        return null;
    }

    if (!request.body) return new Uint8Array();
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            totalBytes += value.byteLength;
            if (totalBytes > MAX_BODY_BYTES) {
                await reader.cancel();
                return null;
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }

    const body = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return body;
}

export async function OPTIONS(request: Request) {
    const origin = request.headers.get("origin");
    return new Response(null, {
        status: 204,
        headers: corsHeaders(normalizeBrowserOrigin(origin) ?? ALLOWED_ORIGIN),
    });
}

export async function POST(request: NextRequest) {
    const requestId = `req_${crypto.randomUUID().replace(/-/g, "")}`;
    let corsOrigin: string | null = ALLOWED_ORIGIN;
    const reject = (
        status: number,
        code: string,
        message: string,
        extraHeaders: Record<string, string> = {}
    ) => errorResponse(status, code, message, requestId, extraHeaders, corsOrigin);
    const rawKey = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
    if (!rawKey) {
        return reject(401, "INVALID_API_KEY", "Invalid or missing API key.");
    }
    if (!rawKey.startsWith(BROWSER_CREDENTIAL_PREFIX) && request.headers.has("origin")) {
        corsOrigin = null;
        return reject(
            403,
            "BROWSER_CREDENTIAL_REQUIRED",
            "Browser requests must use a restricted browser ingestion credential."
        );
    }

    let project: typeof projectsTable.$inferSelect;
    let environment: string;
    let apiKeyId: string | null = null;
    let browserCredential: typeof browserIngestionCredentials.$inferSelect | null = null;
    let browserOrigin: string | undefined;
    let rateLimit: RateLimitResult;

    if (rawKey.startsWith(BROWSER_CREDENTIAL_PREFIX)) {
        let authResult: Awaited<ReturnType<typeof authenticateBrowserCredential>>;
        try {
            authResult = await authenticateBrowserCredential(rawKey);
        } catch (error) {
            console.error(`[V2Ingestion] Browser-credential lookup failed for request ${requestId}:`, error);
            return reject(503, "INGESTION_UNAVAILABLE", "Authentication is temporarily unavailable.", {
                "Retry-After": "1",
            });
        }
        if (!authResult) {
            return reject(401, "INVALID_API_KEY", "Invalid or missing API key.");
        }

        project = authResult.project;
        environment = authResult.credential.environment;
        browserCredential = authResult.credential;
        browserOrigin = normalizeBrowserOrigin(request.headers.get("origin")) ?? undefined;
        if (!browserOrigin || !isBrowserOriginAllowed(browserOrigin, browserCredential.allowedOrigins)) {
            corsOrigin = null;
            return reject(
                403,
                browserOrigin ? "ORIGIN_NOT_ALLOWED" : "ORIGIN_REQUIRED",
                browserOrigin
                    ? "This browser credential is not allowed from the request origin."
                    : "A valid Origin header is required for browser ingestion credentials."
            );
        }
        corsOrigin = browserOrigin;

        const keyHash = hashApiKey(rawKey);
        try {
            const recordedLimit = await recordBrowserCredentialRequest(browserCredential.id, keyHash);
            if (!recordedLimit) {
                return reject(401, "INVALID_API_KEY", "Invalid or missing API key.");
            }
            rateLimit = recordedLimit;
        } catch (error) {
            console.error(`[V2Ingestion] Browser rate-limit lookup failed for request ${requestId}:`, error);
            return reject(503, "INGESTION_UNAVAILABLE", "Rate-limit storage is temporarily unavailable.", {
                "Retry-After": "1",
            });
        }
    } else {
        let authResult: Awaited<ReturnType<typeof authenticateApiKeyCached>>;
        try {
            authResult = await authenticateApiKeyCached(rawKey);
        } catch (error) {
            console.error(`[V2Ingestion] API-key lookup failed for request ${requestId}:`, error);
            return reject(503, "INGESTION_UNAVAILABLE", "Authentication is temporarily unavailable.", {
                "Retry-After": "1",
            });
        }
        if (!authResult) {
            return reject(401, "INVALID_API_KEY", "Invalid or missing API key.");
        }
        project = authResult.project;
        environment = authResult.environment;
        apiKeyId = authResult.apiKeyId;
        rateLimit = checkRateLimit(hashApiKey(rawKey));
    }

    if (project.isArchived) {
        return reject(403, "PROJECT_ARCHIVED", "This project is archived and cannot accept logs.");
    }

    const limitHeaders = rateLimitHeaders(rateLimit);
    if (!rateLimit.allowed) {
        return reject(429, "RATE_LIMITED", "Too many requests.", limitHeaders);
    }

    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
        return reject(400, "INVALID_CONTENT_TYPE", "Content-Type must be application/json.", limitHeaders);
    }

    const bodyBytes = await readBoundedBody(request);
    if (!bodyBytes) {
        return reject(413, "PAYLOAD_TOO_LARGE", "Request body exceeds the 256 KB limit.", limitHeaders);
    }

    let bodyText: string;
    let body: unknown;
    try {
        bodyText = new TextDecoder("utf-8", { fatal: true }).decode(bodyBytes);
        body = JSON.parse(bodyText);
    } catch {
        return reject(400, "INVALID_JSON", "Request body must be valid UTF-8 encoded JSON.", limitHeaders);
    }

    const idempotencyKey = request.headers.get("idempotency-key") ?? undefined;
    if (idempotencyKey !== undefined && (
        new TextEncoder().encode(idempotencyKey).length === 0 ||
        new TextEncoder().encode(idempotencyKey).length > MAX_IDEMPOTENCY_KEY_BYTES
    )) {
        return reject(400, "INVALID_IDEMPOTENCY_KEY", "Idempotency-Key must contain 1 to 128 UTF-8 bytes.", limitHeaders);
    }

    const hash = bodyHash(bodyBytes);
    if (idempotencyKey && !browserCredential) {
        let existing: Awaited<ReturnType<typeof findV2Idempotency>>;
        try {
            existing = await findV2Idempotency(project.id, idempotencyKey, hash);
        } catch (error) {
            console.error(`[V2Ingestion] Idempotency lookup failed for request ${requestId}:`, error);
            return reject(503, "INGESTION_UNAVAILABLE", "Idempotency storage is temporarily unavailable.", {
                ...limitHeaders,
                "Retry-After": "1",
            });
        }
        if (existing.kind === "conflict") {
            return reject(409, "IDEMPOTENCY_KEY_REUSED", "Idempotency-Key was already used with a different request body.", limitHeaders);
        }
        if (existing.kind === "replay") {
            return NextResponse.json(existing.response, {
                status: 202,
                headers: { ...corsHeaders(corsOrigin), "X-Request-ID": existing.response.requestId, ...limitHeaders },
            });
        }
    }

    const receivedAt = new Date();
    const validation = validateV2Request(body, receivedAt.toISOString());
    if (validation.error) {
        const details = validation.isBatch
            ? {
                rejectedEvents: validation.rejected.map((item) => ({
                    ...item,
                    error: { ...item.error, requestId },
                })),
            }
            : {};
        return NextResponse.json(
            {
                success: false,
                error: { ...validation.error, requestId },
                ...details,
            },
            {
                status: 400,
                headers: { ...corsHeaders(corsOrigin), "X-Request-ID": requestId, ...limitHeaders },
            }
        );
    }

    if (
        browserCredential &&
        validation.events.some((event) => event.environment !== undefined && event.environment !== environment)
    ) {
        return reject(
            403,
            "ENVIRONMENT_SCOPE_MISMATCH",
            "This browser credential can only ingest events for its configured environment.",
            limitHeaders
        );
    }

    try {
        const result = await acceptV2Request({
            projectId: project.id,
            userId: project.userId,
            apiKeyId,
            browserCredentialId: browserCredential?.id,
            browserCredentialHash: browserCredential ? hashApiKey(rawKey) : undefined,
            browserOrigin,
            requestId,
            bodyHash: hash,
            idempotencyKey,
            validation,
            receivedAt,
            environment,
            userAgent: request.headers.get("user-agent"),
            ipAddress:
                request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
                request.headers.get("x-real-ip"),
        });

        if (result.kind === "conflict") {
            return reject(409, "IDEMPOTENCY_KEY_REUSED", "Idempotency-Key was already used with a different request body.", limitHeaders);
        }
        if (result.kind === "credential") {
            return reject(401, "INVALID_API_KEY", "Invalid or missing API key.");
        }
        if (result.kind === "quota") {
            const message = result.reason === "BROWSER_DAILY_QUOTA_EXCEEDED"
                ? "This browser credential has reached its daily event limit."
                : "Log limit reached.";
            return reject(429, result.reason, message, {
                ...limitHeaders,
                ...(result.retryAfter ? { "Retry-After": String(result.retryAfter) } : {}),
            });
        }

        return NextResponse.json(result.response, {
            status: 202,
            headers: { ...corsHeaders(corsOrigin), "X-Request-ID": result.response.requestId, ...limitHeaders },
        });
    } catch (error) {
        console.error(`[V2Ingestion] Request ${requestId} failed before durable acceptance:`, error);
        return reject(
            503,
            "INGESTION_UNAVAILABLE",
            "The ingestion service could not durably accept this request. Retry with the same Idempotency-Key.",
            { ...limitHeaders, "Retry-After": "1" }
        );
    }
}
