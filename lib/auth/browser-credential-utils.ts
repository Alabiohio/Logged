import crypto from "crypto";

export const BROWSER_CREDENTIAL_PREFIX = "lgbr_";

export function generateBrowserCredential(): string {
    return `${BROWSER_CREDENTIAL_PREFIX}${crypto.randomBytes(32).toString("hex")}`;
}

export function normalizeBrowserOrigins(value: unknown): string[] | null {
    if (!Array.isArray(value) || value.length === 0 || value.length > 25) return null;

    const origins: string[] = [];
    for (const candidate of value) {
        if (typeof candidate !== "string" || candidate.trim() !== candidate || candidate.length > 2048) {
            return null;
        }

        let url: URL;
        try {
            url = new URL(candidate);
        } catch {
            return null;
        }

        if (
            (url.protocol !== "http:" && url.protocol !== "https:") ||
            url.username ||
            url.password ||
            (url.pathname !== "/" && url.pathname !== "") ||
            url.search ||
            url.hash ||
            url.origin === "null"
        ) {
            return null;
        }

        if (!origins.includes(url.origin)) origins.push(url.origin);
    }

    return origins;
}

export function normalizeBrowserOrigin(origin: string | null): string | null {
    if (!origin || origin === "null") return null;
    const normalized = normalizeBrowserOrigins([origin]);
    return normalized?.[0] ?? null;
}

export function isBrowserOriginAllowed(origin: string | null, allowedOrigins: string[]): boolean {
    const normalized = normalizeBrowserOrigin(origin);
    return normalized !== null && allowedOrigins.includes(normalized);
}

export function normalizeCredentialName(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const name = value.trim();
    return name.length > 0 && name.length <= 80 ? name : null;
}

export function normalizeCredentialLimits(rateLimit: unknown, dailyLimit: unknown) {
    if (
        typeof rateLimit !== "number" ||
        !Number.isInteger(rateLimit) ||
        rateLimit < 1 ||
        rateLimit > 600 ||
        typeof dailyLimit !== "number" ||
        !Number.isInteger(dailyLimit) ||
        dailyLimit < 1 ||
        dailyLimit > 1_000_000
    ) {
        return null;
    }

    return {
        rateLimitPerMinute: rateLimit,
        dailyEventLimit: dailyLimit,
    };
}

export function isBrowserCredentialEnvironment(
    value: unknown
): value is "development" | "staging" | "production" {
    return value === "development" || value === "staging" || value === "production";
}
