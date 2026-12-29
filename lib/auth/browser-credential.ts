import { and, eq, isNull, sql } from "drizzle-orm";
import { browserIngestionCredentials, projects } from "@/db/schema";
import { db } from "@/lib/db";
import { hashApiKey } from "@/lib/auth/api-key";
import type { RateLimitResult } from "@/lib/rate-limit";
import { BROWSER_CREDENTIAL_PREFIX } from "./browser-credential-utils";

export {
    BROWSER_CREDENTIAL_PREFIX,
    generateBrowserCredential,
    isBrowserOriginAllowed,
    normalizeBrowserOrigin,
    normalizeBrowserOrigins,
} from "./browser-credential-utils";

export async function authenticateBrowserCredential(rawKey: string) {
    if (!rawKey.startsWith(BROWSER_CREDENTIAL_PREFIX)) return null;

    const credential = await db.query.browserIngestionCredentials.findFirst({
        where: and(
            eq(browserIngestionCredentials.keyHash, hashApiKey(rawKey)),
            isNull(browserIngestionCredentials.revokedAt)
        ),
    });
    if (!credential) return null;

    const project = await db.query.projects.findFirst({
        where: eq(projects.id, credential.projectId),
    });
    if (!project) return null;

    return { credential, project };
}

export async function recordBrowserCredentialRequest(
    credentialId: string,
    keyHash: string
): Promise<RateLimitResult | null> {
    const now = new Date();
    const windowThreshold = new Date(now.getTime() - 60_000);
    const [credential] = await db
        .update(browserIngestionCredentials)
        .set({
            rateWindowStartedAt: sql`CASE
                WHEN ${browserIngestionCredentials.rateWindowStartedAt} <= ${windowThreshold}
                THEN ${now}
                ELSE ${browserIngestionCredentials.rateWindowStartedAt}
            END`,
            rateWindowCount: sql`CASE
                WHEN ${browserIngestionCredentials.rateWindowStartedAt} <= ${windowThreshold}
                THEN 1
                ELSE LEAST(
                    ${browserIngestionCredentials.rateWindowCount} + 1,
                    ${browserIngestionCredentials.rateLimitPerMinute} + 1
                )
            END`,
            lastUsedAt: now,
            updatedAt: now,
        })
        .where(and(
            eq(browserIngestionCredentials.id, credentialId),
            eq(browserIngestionCredentials.keyHash, keyHash),
            isNull(browserIngestionCredentials.revokedAt)
        ))
        .returning({
            rateLimitPerMinute: browserIngestionCredentials.rateLimitPerMinute,
            rateWindowStartedAt: browserIngestionCredentials.rateWindowStartedAt,
            rateWindowCount: browserIngestionCredentials.rateWindowCount,
        });

    if (!credential) return null;

    return {
        allowed: credential.rateWindowCount <= credential.rateLimitPerMinute,
        limit: credential.rateLimitPerMinute,
        remaining: Math.max(0, credential.rateLimitPerMinute - credential.rateWindowCount),
        resetAt: Math.ceil((credential.rateWindowStartedAt.getTime() + 60_000) / 1000),
    };
}
