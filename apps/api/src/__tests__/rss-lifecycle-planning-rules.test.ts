import { describe, expect, it } from "vitest";
import { evaluateRssLifecycle } from "../services/rss-lifecycle-rules.js";
import {
    fingerprintLifecyclePreview,
    isRssLifecycleWorkerEnabled,
    rssLifecyclePolicySchema,
} from "../services/rss-lifecycle-planning-rules.js";

function preview() {
    return evaluateRssLifecycle(
        {
            draftId: 12,
            binding: null,
            show: null,
            season: null,
            episodes: [],
            resetAt: null,
            sync: null,
            exclusions: [],
            deleteQueued: false,
        },
        new Date("2026-10-17T00:00:00Z"),
    );
}
describe("dry-run lifecycle planning boundaries", () => {
    it("ignores only the per-call evaluation time for deduplication", () => {
        const a = preview();
        expect(fingerprintLifecyclePreview(a)).toBe(
            fingerprintLifecyclePreview({ ...a, evaluatedAt: "2026-10-17T00:01:00.000Z" }),
        );
    });
    it("canonicalises reason ordering but preserves evidence/decision changes", () => {
        const a = preview();
        a.reasons = ["sync-failed", "protected"];
        expect(fingerprintLifecyclePreview(a)).toBe(
            fingerprintLifecyclePreview({ ...a, reasons: ["protected", "sync-failed"] }),
        );
        expect(fingerprintLifecyclePreview(a)).not.toBe(
            fingerprintLifecyclePreview({
                ...a,
                evidence: { ...a.evidence, resetAt: "2026-10-16T00:00:00.000Z" },
            }),
        );
    });
    it.each(["executionAllowed", "remoteVerified"] as const)(
        "rejects an executable or supposedly verified %s result",
        (field) => {
            expect(() =>
                fingerprintLifecyclePreview({ ...preview(), [field]: true } as never),
            ).toThrow();
        },
    );
    it("rejects extra or secret-like fields instead of persisting them", () => {
        expect(() =>
            fingerprintLifecyclePreview({ ...preview(), feedUrl: "fixture-private-feed" } as never),
        ).toThrow();
    });
    it.each(["", "false", "1", "yes", "TRUE", " true "])(
        "requires exact true to start the independent worker: %j",
        (value) => {
            expect(isRssLifecycleWorkerEnabled(value)).toBe(false);
        },
    );
    it("allows an explicit true without authorizing remote execution", () => {
        expect(isRssLifecycleWorkerEnabled("true")).toBe(true);
        expect(preview().executionAllowed).toBe(false);
    });
    it.each([4, 1441, 5.5, NaN])("rejects invalid policy interval %s", (intervalMinutes) => {
        expect(
            rssLifecyclePolicySchema.safeParse({
                enabled: true,
                intervalMinutes,
                expectedRevision: 0,
            }).success,
        ).toBe(false);
    });
    it.each([5, 60, 1440])("accepts a supported interval %s", (intervalMinutes) => {
        expect(
            rssLifecyclePolicySchema.parse({
                enabled: false,
                intervalMinutes,
                expectedRevision: 0,
            }),
        ).toMatchObject({ enabled: false });
    });
    it("requires an explicit policy and rejects user/execution/unknown fields", () => {
        for (const input of [
            {},
            { enabled: "true", intervalMinutes: 60, expectedRevision: 0 },
            { enabled: true, intervalMinutes: 60, expectedRevision: 0, userId: 9 },
            { enabled: true, intervalMinutes: 60, expectedRevision: 0, execute: true },
            { enabled: true, intervalMinutes: 60, expectedRevision: -1 },
        ])
            expect(rssLifecyclePolicySchema.safeParse(input).success).toBe(false);
    });
});
