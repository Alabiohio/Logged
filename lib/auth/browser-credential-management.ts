import { auth } from "@/lib/auth";
import {
    authorizeProjectAccess,
    ProjectForbiddenError,
    ProjectNotFoundError,
    UnauthorizedProjectAccessError,
} from "@/lib/projects";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import {
    isBrowserCredentialEnvironment,
    normalizeCredentialLimits,
    normalizeCredentialName,
} from "./browser-credential-utils";

export {
    isBrowserCredentialEnvironment,
    normalizeCredentialLimits,
    normalizeCredentialName,
} from "./browser-credential-utils";

export async function authorizeBrowserCredentialManagement(projectId: string) {
    const session = await auth.api.getSession({ headers: await headers() });
    if (!session?.user) {
        return {
            authorized: false as const,
            response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
        };
    }

    try {
        const project = await authorizeProjectAccess(session, projectId);
        return {
            authorized: true as const,
            project,
            userId: session.user.id,
        };
    } catch (error) {
        if (error instanceof UnauthorizedProjectAccessError) {
            return {
                authorized: false as const,
                response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
            };
        }
        if (error instanceof ProjectForbiddenError) {
            return {
                authorized: false as const,
                response: NextResponse.json(
                    { error: "You do not have permission to access this project" },
                    { status: 403 },
                ),
            };
        }
        if (error instanceof ProjectNotFoundError) {
            return {
                authorized: false as const,
                response: NextResponse.json({ error: "Project not found" }, { status: 404 }),
            };
        }
        throw error;
    }
}

export function browserCredentialView(credential: {
    id: string;
    name: string;
    environment: string;
    keyPrefix: string;
    allowedOrigins: string[];
    rateLimitPerMinute: number;
    dailyEventLimit: number;
    dailyEventCount: number;
    dailyWindowStartedAt: Date;
    createdAt: Date;
    updatedAt: Date;
    lastUsedAt: Date | null;
    revokedAt: Date | null;
}) {
    return {
        id: credential.id,
        name: credential.name,
        environment: credential.environment,
        keyPrefix: credential.keyPrefix,
        allowedOrigins: credential.allowedOrigins,
        rateLimitPerMinute: credential.rateLimitPerMinute,
        dailyEventLimit: credential.dailyEventLimit,
        dailyEventCount: credential.dailyEventCount,
        dailyWindowStartedAt: credential.dailyWindowStartedAt,
        createdAt: credential.createdAt,
        updatedAt: credential.updatedAt,
        lastUsedAt: credential.lastUsedAt,
        revokedAt: credential.revokedAt,
    };
}

