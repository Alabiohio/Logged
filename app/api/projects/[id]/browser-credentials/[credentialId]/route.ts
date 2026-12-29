import { and, eq, isNull } from "drizzle-orm";
import { NextResponse } from "next/server";
import { browserIngestionCredentials } from "@/db/schema";
import { db } from "@/lib/db";
import {
    authorizeBrowserCredentialManagement,
    browserCredentialView,
    normalizeCredentialLimits,
    normalizeCredentialName,
} from "@/lib/auth/browser-credential-management";
import { normalizeBrowserOrigins } from "@/lib/auth/browser-credential";

type RouteContext = { params: Promise<{ id: string; credentialId: string }> };

export async function PATCH(request: Request, { params }: RouteContext) {
    try {
        const { id, credentialId } = await params;
        const access = await authorizeBrowserCredentialManagement(id);
        if (!access.authorized) return access.response;

        let parsedBody: unknown;
        try {
            parsedBody = await request.json();
        } catch {
            return NextResponse.json({ error: "Request body must be valid JSON" }, { status: 400 });
        }
        if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
            return NextResponse.json({ error: "Request body must be a JSON object" }, { status: 400 });
        }
        const body = parsedBody as Record<string, unknown>;

        const name = normalizeCredentialName(body.name);
        const origins = normalizeBrowserOrigins(body.allowedOrigins);
        const limits = normalizeCredentialLimits(body.rateLimitPerMinute, body.dailyEventLimit);
        if (!name || !origins || !limits) {
            return NextResponse.json({
                error: "Provide a name, 1-25 exact HTTP(S) origins, and valid limits.",
            }, { status: 400 });
        }

        const [updated] = await db
            .update(browserIngestionCredentials)
            .set({
                name,
                allowedOrigins: origins,
                rateLimitPerMinute: limits.rateLimitPerMinute,
                dailyEventLimit: limits.dailyEventLimit,
                updatedAt: new Date(),
            })
            .where(and(
                eq(browserIngestionCredentials.id, credentialId),
                eq(browserIngestionCredentials.projectId, id),
                isNull(browserIngestionCredentials.revokedAt)
            ))
            .returning();

        if (!updated) {
            return NextResponse.json({ error: "Active browser credential not found" }, { status: 404 });
        }

        return NextResponse.json({ credential: browserCredentialView(updated) });
    } catch (error) {
        console.error("Error restricting browser credential:", error);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}

export async function DELETE(_request: Request, { params }: RouteContext) {
    try {
        const { id, credentialId } = await params;
        const access = await authorizeBrowserCredentialManagement(id);
        if (!access.authorized) return access.response;

        const [revoked] = await db
            .update(browserIngestionCredentials)
            .set({ revokedAt: new Date(), updatedAt: new Date() })
            .where(and(
                eq(browserIngestionCredentials.id, credentialId),
                eq(browserIngestionCredentials.projectId, id),
                isNull(browserIngestionCredentials.revokedAt)
            ))
            .returning({ id: browserIngestionCredentials.id });

        if (!revoked) {
            return NextResponse.json({ error: "Active browser credential not found" }, { status: 404 });
        }

        return new Response(null, { status: 204 });
    } catch (error) {
        console.error("Error revoking browser credential:", error);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}
