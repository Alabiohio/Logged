import crypto from "crypto";
import { and, eq, isNull } from "drizzle-orm";
import { NextResponse } from "next/server";
import { browserIngestionCredentials } from "@/db/schema";
import { db } from "@/lib/db";
import { hashApiKey } from "@/lib/auth/api-key";
import {
    authorizeBrowserCredentialManagement,
    browserCredentialView,
} from "@/lib/auth/browser-credential-management";
import { generateBrowserCredential } from "@/lib/auth/browser-credential";

type RouteContext = { params: Promise<{ id: string; credentialId: string }> };

export async function POST(_request: Request, { params }: RouteContext) {
    try {
        const { id, credentialId } = await params;
        const access = await authorizeBrowserCredentialManagement(id);
        if (!access.authorized) return access.response;

        const rawKey = generateBrowserCredential();
        const [rotated] = await db
            .update(browserIngestionCredentials)
            .set({
                keyPrefix: rawKey.slice(0, 12),
                keyHash: hashApiKey(rawKey),
                rateWindowStartedAt: new Date(),
                rateWindowCount: 0,
                dailyWindowStartedAt: new Date(),
                dailyEventCount: 0,
                lastUsedAt: null,
                updatedAt: new Date(),
            })
            .where(and(
                eq(browserIngestionCredentials.id, credentialId),
                eq(browserIngestionCredentials.projectId, id),
                isNull(browserIngestionCredentials.revokedAt)
            ))
            .returning();

        if (!rotated) {
            return NextResponse.json({ error: "Active browser credential not found" }, { status: 404 });
        }

        return NextResponse.json({
            credential: browserCredentialView(rotated),
            browserKey: rawKey,
        }, { headers: { "Cache-Control": "no-store" } });
    } catch (error) {
        console.error("Error rotating browser credential:", error);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}
