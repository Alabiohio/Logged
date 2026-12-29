import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { validateV2Request } from "./v2-contract";

function fixture(path: string): unknown {
    return JSON.parse(readFileSync(resolve(process.cwd(), path), "utf8")) as unknown;
}

test("valid single and batch conformance fixtures pass", () => {
    const single = validateV2Request(fixture("conformance/v2/valid/single-event.json"));
    const batch = validateV2Request(fixture("conformance/v2/valid/batch.json"));
    assert.equal(single.error, undefined);
    assert.equal(single.events.length, 1);
    assert.equal(batch.error, undefined);
    assert.equal(batch.events.length, 2);
});

test("partial batches reject invalid items and retain valid indexes", () => {
    const result = validateV2Request(fixture("conformance/v2/invalid/partial-batch.json"));
    assert.equal(result.error, undefined);
    assert.deepEqual(result.eventIndexes, [0]);
    assert.deepEqual(result.rejected.map((item) => item.index), [1]);
    assert.equal(result.rejected[0].error.code, "INVALID_LOG_LEVEL");
});

test("a non-array events property is rejected as an invalid batch envelope", () => {
    const result = validateV2Request({ events: "not-an-array" });
    assert.equal(result.isBatch, true);
    assert.equal(result.error?.code, "INVALID_BATCH");
});

test("invalid timestamps and multibyte UTF-8 field overages are rejected", () => {
    const invalidTimestamp = validateV2Request(fixture("conformance/v2/invalid/invalid-timestamp.json"));
    assert.equal(invalidTimestamp.error?.code, "INVALID_TIMESTAMP");

    const oversizedMessage = validateV2Request({
        level: "info",
        message: "🙂".repeat(2561),
    });
    assert.equal(oversizedMessage.error?.code, "FIELD_TOO_LARGE");
});

test("timestamps normalize to UTC and reject values beyond the future tolerance", () => {
    const validTimestamp = new Date(Date.now() - 60_000).toISOString();
    const valid = validateV2Request({
        level: "info",
        message: "Timestamp accepted",
        timestamp: validTimestamp,
        ignoredFutureField: true,
    });
    assert.equal(valid.error, undefined);
    assert.equal(valid.events[0].timestamp, validTimestamp);

    const future = new Date(Date.now() + 6 * 60_000).toISOString();
    const invalid = validateV2Request({
        level: "info",
        message: "Timestamp too far in the future",
        timestamp: future,
    });
    assert.equal(invalid.error?.code, "INVALID_TIMESTAMP");
});
