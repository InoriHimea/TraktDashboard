import { describe, expect, it } from "vitest";
import {
    auditHistoryOverlaps,
    classifyHistoryPair,
    type HistoryOverlapEvent,
    type HistoryOverlapInput,
} from "../services/history-overlap.js";

function event(id: string, changes: Partial<HistoryOverlapEvent> = {}): HistoryOverlapEvent {
    return {
        id,
        userId: "test-user",
        workId: "test-show",
        mediaId: "episode-a",
        mediaType: "episode",
        provider: "test-provider",
        accountId: "test-account",
        externalEventId: id,
        watchedAt: "2026-01-01T10:00:00Z",
        timestampKind: "unknown",
        timestampPrecisionMs: null,
        clockDomain: "synthetic-clock",
        runtimeSeconds: null,
        runtimeSource: "unknown",
        session: null,
        attempt: null,
        ...changes,
    };
}

function input(events: HistoryOverlapEvent[]): HistoryOverlapInput {
    return {
        scope: {
            userId: "test-user",
            workId: "test-show",
            start: "2026-01-01T00:00:00Z",
            end: "2026-01-02T00:00:00Z",
            capturedAt: "2026-01-02T01:00:00Z",
            origin: "synthetic",
        },
        coverage: {
            complete: true,
            expectedRecords: events.length,
            expectedPages: null,
            receivedPages: [],
            stableSnapshot: true,
        },
        events,
        candidateWindowHours: 72,
    };
}

const session = (start: string, end: string) => ({ start, end, evidence: "synthetic-start-stop" });
const estimated = {
    timestampKind: "end" as const,
    timestampPrecisionMs: 60_000,
    runtimeSource: "file" as const,
};

describe("history overlap evidence", () => {
    it("keeps the same external event separate from its timestamp correction", () => {
        const a = event("row-a", { externalEventId: "external-a" });
        const b = event("row-b", {
            externalEventId: "external-a",
            watchedAt: "2026-01-01T10:01:00Z",
        });
        const result = classifyHistoryPair(a, b);
        expect(result.eventIdentity).toBe("same-external-event");
        expect(result.automaticAction).toBe("none");
    });

    it("flags an external identity claimed by different media, without repairing it", () => {
        const result = classifyHistoryPair(
            event("a"),
            event("b", { externalEventId: "a", mediaId: "episode-b" }),
        );
        expect(result.eventIdentity).toBe("external-identity-conflict");
        expect(result.automaticAction).toBe("none");
    });

    it("does not collide an episode and a movie with the same numeric media ID", () => {
        const a = event("a", { mediaId: "1" });
        const b = event("b", { mediaId: "1", mediaType: "movie", externalEventId: "a" });
        const pair = classifyHistoryPair(a, b);
        expect(pair.mediaRelation).toBe("cross-media");
        expect(pair.eventIdentity).toBe("external-identity-conflict");
        expect(auditHistoryOverlaps(input([a, b])).status).toBe("incomplete");
    });

    it("does not merge different IDs at the same time", () => {
        const report = auditHistoryOverlaps(input([event("a"), event("b")]));
        expect(report.pairs[0].eventIdentity).toBe("different-external-events");
        expect(report.pairs[0].timing.relation).toBe("unknown");
        expect(report.duplicateDecision).toBe("not-determined");
        expect(report.automaticAction).toBe("none");
    });

    it("does not equate IDs from different provider accounts", () => {
        for (const change of [{ accountId: "other-account" }, { provider: "other-provider" }]) {
            const pair = classifyHistoryPair(
                event("a"),
                event("b", { externalEventId: "a", ...change }),
            );
            expect(pair.eventIdentity).toBe("unknown");
            expect(pair.attemptIdentity).toBe("unknown");
        }
    });

    it("does not compare different users or works", () => {
        for (const change of [{ userId: "other-user" }, { workId: "other-show" }]) {
            const pair = classifyHistoryPair(event("a"), event("b", change));
            expect(pair.mediaRelation).toBe("out-of-scope");
            expect(pair.timing.relation).toBe("unknown");
        }
    });

    it("only correlates an explicitly scoped playback attempt for the same media", () => {
        const attempt = {
            id: "attempt-1",
            namespace: "device-local-attempts",
            kind: "playback-attempt" as const,
        };
        const a = event("a", { attempt });
        expect(classifyHistoryPair(a, event("b", { attempt })).attemptIdentity).toBe(
            "same-playback-attempt",
        );
        for (const b of [
            event("b", { attempt: { ...attempt, kind: "connection" } }),
            event("b", { attempt: { ...attempt, namespace: "different-namespace" } }),
            event("b", { attempt, mediaId: "episode-b" }),
            event("b", { attempt, accountId: "other-account" }),
        ]) {
            expect(classifyHistoryPair(a, b).attemptIdentity).toBe("unknown");
        }
    });

    it("does not treat a reused attempt identifier on different devices as one viewing", () => {
        const attempt = { id: "local-1", namespace: "attempts", kind: "playback-attempt" as const };
        const interval = session("2026-01-01T09:50:00Z", "2026-01-01T10:00:00Z");
        const a = event("a", { attempt, session: { ...interval, deviceId: "device-a" } });
        const b = event("b", { attempt, session: { ...interval, deviceId: "device-b" } });
        const pair = classifyHistoryPair(a, b);
        expect(pair.attemptIdentity).toBe("unknown");
        expect(pair.timing.relation).toBe("session-overlap");
        expect(pair.automaticAction).toBe("none");
    });

    it("preserves separately identified playback attempts", () => {
        const a = event("a", {
            attempt: { id: "first", namespace: "attempts", kind: "playback-attempt" },
        });
        const b = event("b", {
            attempt: { id: "second", namespace: "attempts", kind: "playback-attempt" },
        });
        expect(classifyHistoryPair(a, b).attemptIdentity).toBe("different-playback-attempts");
        expect(a.externalEventId).toBe("a");
        expect(b.externalEventId).toBe("b");
    });

    it("detects cross-episode supplied-session overlap without declaring a duplicate", () => {
        const a = event("a", { session: session("2026-01-01T09:50:00Z", "2026-01-01T10:00:00Z") });
        const b = event("b", {
            mediaId: "episode-b",
            session: session("2026-01-01T09:59:00Z", "2026-01-01T10:05:00Z"),
        });
        const pair = classifyHistoryPair(a, b);
        expect(pair.mediaRelation).toBe("cross-media");
        expect(pair.timing).toMatchObject({ relation: "session-overlap", overlapMs: 60_000 });
        expect(pair.automaticAction).toBe("none");
        expect(auditHistoryOverlaps(input([a, b])).duplicateDecision).toBe("not-determined");
    });

    it("does not compare supplied intervals from unknown or different clock domains", () => {
        const a = event("a", { session: session("2026-01-01T09:50:00Z", "2026-01-01T10:00:00Z") });
        for (const clockDomain of [null, "uncalibrated-other-clock"]) {
            const b = event("b", {
                clockDomain,
                session: session("2026-01-01T09:59:00Z", "2026-01-01T10:05:00Z"),
            });
            expect(classifyHistoryPair(a, b).timing.relation).toBe("unknown");
            expect(auditHistoryOverlaps(input([a, b])).actualPlaybackOverlap).toBe("unknown");
        }
    });

    it("rejects unsupported sub-millisecond timestamps instead of rounding away an overlap", () => {
        const a = event("a", {
            timestampPrecisionMs: 0.1,
            session: session("2026-01-01T09:50:00Z", "2026-01-01T10:00:00.0009Z"),
        });
        const b = event("b", {
            timestampPrecisionMs: 0.1,
            session: session("2026-01-01T10:00:00.0001Z", "2026-01-01T10:05:00Z"),
        });
        expect(() => auditHistoryOverlaps(input([a, b]))).toThrow("invalid-audit-input");
        expect(classifyHistoryPair(a, b).timing.relation).toBe("unknown");
    });

    it("rejects fractional precision finer than the supported millisecond clock", () => {
        const data = input([event("a", { timestampPrecisionMs: 0.1 })]);
        expect(() => auditHistoryOverlaps(data)).toThrow("invalid-audit-input");
    });

    it("treats half-open intervals that touch as disjoint", () => {
        const a = event("a", { session: session("2026-01-01T09:50:00Z", "2026-01-01T10:00:00Z") });
        const b = event("b", { session: session("2026-01-01T10:00:00Z", "2026-01-01T10:05:00Z") });
        expect(classifyHistoryPair(a, b).timing).toMatchObject({
            relation: "session-disjoint",
            overlapMs: 0,
        });
    });

    it.each([
        ["2026-01-01T07:55:00Z", "2026-01-01T07:59:00Z", 210.026667, 249.898667, 9898.667],
        ["2026-01-01T08:17:00Z", "2026-01-01T08:22:00Z", 210.026667, 301.333333, 1333.333],
    ])(
        "does not upgrade rounded end-minus-runtime estimates into real overlap",
        (first, second, runtimeA, runtimeB, overlapMs) => {
            const a = event("a", { ...estimated, watchedAt: first, runtimeSeconds: runtimeA });
            const b = event("b", {
                ...estimated,
                mediaId: "episode-b",
                watchedAt: second,
                runtimeSeconds: runtimeB,
            });
            const pair = classifyHistoryPair(a, b);
            expect(pair.timing.relation).toBe("estimated-overlap");
            expect(pair.timing.overlapMs).toBeCloseTo(overlapMs, 1);
            expect(pair.timing.bases).toEqual(["estimated", "estimated"]);
            expect(pair.automaticAction).toBe("none");
        },
    );

    it("keeps non-overlapping estimates distinct from proof about actual playback", () => {
        const a = event("a", { ...estimated, runtimeSeconds: 120 });
        const b = event("b", {
            ...estimated,
            runtimeSeconds: 120,
            watchedAt: "2026-01-01T10:15:00Z",
        });
        const report = auditHistoryOverlaps(input([a, b]));
        expect(report.pairs[0].timing.relation).toBe("estimated-disjoint");
        expect(report.actualPlaybackOverlap).toBe("unknown");
        expect(report.duplicateDecision).toBe("not-determined");
    });

    it("does not infer start/end semantics or precision from runtime", () => {
        for (const change of [
            { timestampKind: "unknown" as const },
            { timestampPrecisionMs: null },
            { runtimeSource: "unknown" as const },
            { watchedAt: null },
        ]) {
            const a = event("a", { ...estimated, runtimeSeconds: 300, ...change });
            expect(
                classifyHistoryPair(a, event("b", { ...estimated, runtimeSeconds: 300 })).timing
                    .relation,
            ).toBe("unknown");
        }
    });

    it("labels a session-versus-runtime comparison as estimated", () => {
        const a = event("a", { session: session("2026-01-01T09:55:00Z", "2026-01-01T10:01:00Z") });
        const b = event("b", { ...estimated, runtimeSeconds: 300 });
        expect(classifyHistoryPair(a, b).timing.relation).toBe("estimated-overlap");
    });

    it("keeps supplied sessions independent of seek/rate/runtime estimates", () => {
        const a = event("a", {
            ...estimated,
            runtimeSeconds: 60,
            session: session("2026-01-01T09:40:00Z", "2026-01-01T10:00:00Z"),
        });
        const b = event("b", {
            ...estimated,
            runtimeSeconds: 60,
            session: session("2026-01-01T09:59:00Z", "2026-01-01T10:20:00Z"),
        });
        expect(classifyHistoryPair(a, b).timing).toMatchObject({
            relation: "session-overlap",
            overlapMs: 60_000,
        });
    });

    it("retains proximity-only clusters and reports cross-episode overlap separately", () => {
        const a = event("a", { ...estimated, runtimeSeconds: 300 });
        const b = event("b", {
            ...estimated,
            runtimeSeconds: 300,
            watchedAt: "2026-01-01T10:01:00Z",
        });
        const c = event("c", { ...estimated, runtimeSeconds: 300, mediaId: "episode-c" });
        const report = auditHistoryOverlaps(input([a, b, c]));
        expect(report.candidateGroups).toEqual([
            { eventIds: ["a", "b"], evidence: "time-proximity-only", automaticAction: "none" },
        ]);
        expect(report.pairs.some((p) => p.mediaRelation === "cross-media")).toBe(true);
    });

    it("is immutable and deterministic under input order changes", () => {
        const a = event("b");
        const b = event("a");
        const data = input([a, b]);
        const before = JSON.stringify(data);
        const report = auditHistoryOverlaps(data);
        expect(JSON.stringify(data)).toBe(before);
        expect(auditHistoryOverlaps(input([b, a]))).toEqual(report);
    });

    it.each([
        { complete: false },
        { expectedRecords: 3 },
        { expectedRecords: null },
        { stableSnapshot: false },
        { expectedPages: 2, receivedPages: [1] },
        { expectedPages: 2, receivedPages: [1, 1] },
        { expectedPages: 1, receivedPages: [2] },
    ])("never presents an incomplete collection as clear", (coverage) => {
        const data = input([event("a"), event("b")]);
        data.coverage = { ...data.coverage, ...coverage };
        const report = auditHistoryOverlaps(data);
        expect(report.status).toBe("incomplete");
        expect(report.duplicateDecision).toBe("not-determined");
        expect(report.realtimeCloudVerified).toBe(false);
    });

    it("accepts a complete single snapshot and a complete paginated snapshot", () => {
        const data = input([event("a")]);
        expect(auditHistoryOverlaps(data).status).toBe("diagnostic-only");
        data.coverage = { ...data.coverage, expectedPages: 2, receivedPages: [2, 1] };
        expect(auditHistoryOverlaps(data).status).toBe("diagnostic-only");
    });

    it("caps reported pairs and marks truncation instead of silently dropping findings", () => {
        const data = input(Array.from({ length: 34 }, (_, i) => event(String(i))));
        const report = auditHistoryOverlaps(data);
        expect(report.pairs).toHaveLength(500);
        expect(report.pairsTruncated).toBe(true);
        expect(report.status).toBe("incomplete");
    });

    it("never calls a cache a live cloud verification, even when input is complete", () => {
        const data = input([event("a"), event("b")]);
        data.scope.origin = "cache";
        const report = auditHistoryOverlaps(data);
        expect(report.sourceKind).toBe("cache");
        expect(report.realtimeCloudVerified).toBe(false);
        expect(report.actualPlaybackOverlap).toBe("unknown");
    });

    it.each([
        (d: HistoryOverlapInput) => {
            d.events[0].userId = "wrong-user";
        },
        (d: HistoryOverlapInput) => {
            d.events[0].workId = "wrong-show";
        },
        (d: HistoryOverlapInput) => {
            d.events[0].watchedAt = "2026-01-02T00:00:00Z";
        },
        (d: HistoryOverlapInput) => {
            d.events.push({ ...d.events[0] });
        },
        (d: HistoryOverlapInput) => {
            d.events[0].watchedAt = "not-a-date";
        },
        (d: HistoryOverlapInput) => {
            d.events[0].runtimeSeconds = -1;
        },
        (d: HistoryOverlapInput) => {
            d.events[0].runtimeSeconds = Number.POSITIVE_INFINITY;
        },
        (d: HistoryOverlapInput) => {
            d.events[0].timestampPrecisionMs = 0;
        },
        (d: HistoryOverlapInput) => {
            d.events[0].session = session("2026-01-01T10:00:00Z", "2026-01-01T09:00:00Z");
        },
        (d: HistoryOverlapInput) => {
            d.scope.end = d.scope.start;
        },
    ])("rejects malformed identities, ranges and unsupported evidence", (mutate) => {
        const data = input([event("a")]);
        mutate(data);
        expect(() => auditHistoryOverlaps(data)).toThrow();
    });

    it("rejects unknown input fields without exposing their values", () => {
        const data = { ...input([event("a")]), token: "synthetic-private-marker" };
        expect(() => auditHistoryOverlaps(data)).toThrow("invalid-audit-input");
        try {
            auditHistoryOverlaps(data);
        } catch (error) {
            expect(String(error)).not.toContain("synthetic-private-marker");
        }
    });
});
