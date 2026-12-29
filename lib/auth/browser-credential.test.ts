import assert from "node:assert/strict";
import test from "node:test";
import {
    generateBrowserCredential,
    isBrowserCredentialEnvironment,
    isBrowserOriginAllowed,
    normalizeCredentialLimits,
    normalizeCredentialName,
    normalizeBrowserOrigins,
} from "./browser-credential-utils";

test("browser credentials have a distinct public-key prefix and high-entropy token", () => {
    assert.match(generateBrowserCredential(), /^lgbr_[a-f0-9]{64}$/);
});

test("browser origins normalize to exact HTTP(S) origins", () => {
    assert.deepEqual(
        normalizeBrowserOrigins(["https://example.com/", "http://localhost:3000"]),
        ["https://example.com", "http://localhost:3000"],
    );
    assert.equal(normalizeBrowserOrigins(["https://example.com/app"]), null);
    assert.equal(normalizeBrowserOrigins(["*"]), null);
    assert.equal(normalizeBrowserOrigins(["null"]), null);
    assert.equal(normalizeBrowserOrigins(["https://user:pass@example.com"]), null);
});

test("origin matching requires an exact scheme, hostname, and port", () => {
    const allowed = ["https://example.com", "http://localhost:3000"];

    assert.equal(isBrowserOriginAllowed("https://example.com", allowed), true);
    assert.equal(isBrowserOriginAllowed("http://example.com", allowed), false);
    assert.equal(isBrowserOriginAllowed("https://example.com:8443", allowed), false);
    assert.equal(isBrowserOriginAllowed("http://localhost:3001", allowed), false);
    assert.equal(isBrowserOriginAllowed(null, allowed), false);
});

test("credential limits and environments are bounded", () => {
    assert.deepEqual(normalizeCredentialLimits(60, 10000), {
        rateLimitPerMinute: 60,
        dailyEventLimit: 10000,
    });
    assert.equal(normalizeCredentialLimits(0, 10000), null);
    assert.equal(normalizeCredentialLimits(601, 10000), null);
    assert.equal(normalizeCredentialLimits(60, 1000001), null);
    assert.equal(normalizeCredentialLimits(60.5, 10000), null);
    assert.equal(normalizeCredentialName("  Web app  "), "Web app");
    assert.equal(normalizeCredentialName(" "), null);
    assert.equal(isBrowserCredentialEnvironment("staging"), true);
    assert.equal(isBrowserCredentialEnvironment("local"), false);
});
