import crypto from "crypto";
import { desc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { browserIngestionCredentials } from "@/db/schema";
import { db } from "@/lib/db";
import { hashApiKey } from "@/lib/auth/api-key";
import {
    authorizeBrowserCredentialManagement,
    browserCredentialView,
    isBrowserCredentialEnvironment,
    normalizeCredentialLimits,
    normalizeCredentialName,
} from "@/lib/auth/browser-credential-management";
import { generateBrowserCredential, normalizeBrowserOrigins } from "@/lib/auth/browser-credential";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: RouteContext) {
    try {
        const { id } = await params;
        const access = await authorizeBrowserCredentialManagement(id);
        if (!access.authorized) return access.response;

        const credentials = await db
            .select()
            .from(browserIngestionCredentials)
            .where(eq(browserIngestionCredentials.projectId, id))
            .orderBy(desc(browserIngestionCredentials.createdAt));

        return NextResponse.json({ credentials: credentials.map(browserCredentialView) });
    } catch (error) {
        console.error("Error listing browser credentials:", error);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}

export async function POST(request: Request, { params }: RouteContext) {
    try {
        const { id } = await params;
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
        if (!name || !origins || !limits || !isBrowserCredentialEnvironment(body.environment)) {
            return NextResponse.json({
                error: "Provide a name, valid environment, 1-25 exact HTTP(S) origins, and valid limits.",
            }, { status: 400 });
        }

        const rawKey = generateBrowserCredential();
        const [created] = await db
            .insert(browserIngestionCredentials)
            .values({
                id: crypto.randomUUID(),
                projectId: id,
                createdBy: access.userId,
                name,
                environment: body.environment,
                keyPrefix: rawKey.slice(0, 12),
                keyHash: hashApiKey(rawKey),
                allowedOrigins: origins,
                rateLimitPerMinute: limits.rateLimitPerMinute,
                dailyEventLimit: limits.dailyEventLimit,
            })
            .returning();

        if (!created) {
            return NextResponse.json({ error: "Failed to create browser credential" }, { status: 500 });
        }

        return NextResponse.json({
            credential: browserCredentialView(created),
            browserKey: rawKey,
        }, { status: 201, headers: { "Cache-Control": "no-store" } });
    } catch (error) {
        console.error("Error creating browser credential:", error);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}
