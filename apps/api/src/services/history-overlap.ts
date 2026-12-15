import { z } from "zod";
import { clusterBursts } from "./history-clusters.js";

const identity = z
    .string()
    .min(1)
    .max(160)
    .refine(
        (value) =>
            value === value.trim() &&
            [...value].every((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127),
    );
const subMillisecondTimestamp = /\.\d{4}/;
const timestamp = z.iso
    .datetime({ offset: true })
    .refine((value) => !subMillisecondTimestamp.test(value));

function timestampMillis(value: string): number {
    return subMillisecondTimestamp.test(value) ? NaN : Date.parse(value);
}
const eventSchema = z
    .object({
        id: identity,
        userId: identity,
        workId: identity,
        mediaId: identity,
        mediaType: z.enum(["episode", "movie"]),
        provider: identity,
        accountId: identity,
        externalEventId: identity.nullable(),
        watchedAt: timestamp.nullable(),
        timestampKind: z.enum(["start", "end", "unknown"]),
        timestampPrecisionMs: z.number().int().positive().max(86_400_000).nullable(),
        clockDomain: identity.nullable(),
        runtimeSeconds: z.number().positive().max(604_800).nullable(),
        runtimeSource: z.enum(["file", "metadata", "unknown"]),
        session: z
            .object({
                start: timestamp,
                end: timestamp,
                evidence: identity,
                deviceId: identity.nullable().optional(),
            })
            .strict()
            .nullable(),
        attempt: z
            .object({
                id: identity,
                namespace: identity,
                kind: z.enum(["playback-attempt", "connection"]),
            })
            .strict()
            .nullable(),
    })
    .strict();

const inputSchema = z
    .object({
        scope: z
            .object({
                userId: identity,
                workId: identity,
                start: timestamp,
                end: timestamp,
                capturedAt: timestamp,
                origin: z.enum(["cache", "live", "synthetic"]),
            })
            .strict(),
        coverage: z
            .object({
                complete: z.boolean(),
                expectedRecords: z.number().int().nonnegative().nullable(),
                expectedPages: z.number().int().nonnegative().max(1000).nullable(),
                receivedPages: z.array(z.number().int().positive()).max(1000),
                stableSnapshot: z.boolean(),
            })
            .strict(),
        events: z.array(eventSchema).max(500),
        candidateWindowHours: z.number().positive().max(720),
    })
    .strict();

export type HistoryOverlapEvent = z.infer<typeof eventSchema>;
export type HistoryOverlapInput = z.infer<typeof inputSchema>;
type IntervalBasis = "session" | "estimated" | "unknown";
type Interval = { start: number; end: number; basis: Exclude<IntervalBasis, "unknown"> };
type EventIdentity =
    | "same-external-event"
    | "external-identity-conflict"
    | "different-external-events"
    | "unknown";
type AttemptIdentity = "same-playback-attempt" | "different-playback-attempts" | "unknown";
type TemporalRelation =
    | "session-overlap"
    | "session-disjoint"
    | "estimated-overlap"
    | "estimated-disjoint"
    | "unknown";

export interface HistoryOverlapPair {
    eventIds: [string, string];
    mediaRelation: "same-media" | "cross-media" | "out-of-scope";
    eventIdentity: EventIdentity;
    attemptIdentity: AttemptIdentity;
    timing: {
        relation: TemporalRelation;
        overlapMs: number | null;
        bases: [IntervalBasis, IntervalBasis];
        timestampPrecisionsMs: [number | null, number | null];
        gaps: string[];
    };
    automaticAction: "none";
}

function intervalOf(event: HistoryOverlapEvent): Interval | null {
    if (event.session) {
        const start = timestampMillis(event.session.start);
        const end = timestampMillis(event.session.end);
        return Number.isFinite(start) && Number.isFinite(end) && end > start
            ? { start, end, basis: "session" }
            : null;
    }
    const point = event.watchedAt === null ? NaN : timestampMillis(event.watchedAt);
    if (
        !Number.isFinite(point) ||
        event.timestampKind === "unknown" ||
        event.timestampPrecisionMs === null ||
        !Number.isFinite(event.timestampPrecisionMs) ||
        event.timestampPrecisionMs <= 0 ||
        event.runtimeSeconds === null ||
        !Number.isFinite(event.runtimeSeconds) ||
        event.runtimeSeconds <= 0 ||
        event.runtimeSource === "unknown"
    )
        return null;
    const duration = event.runtimeSeconds * 1000;
    return event.timestampKind === "end"
        ? { start: point - duration, end: point, basis: "estimated" }
        : { start: point, end: point + duration, basis: "estimated" };
}

/** These are relations between supplied records, never deletion decisions. */
export function classifyHistoryPair(
    a: HistoryOverlapEvent,
    b: HistoryOverlapEvent,
): HistoryOverlapPair {
    const inScope = a.userId === b.userId && a.workId === b.workId;
    const sameMedia = a.mediaId === b.mediaId && a.mediaType === b.mediaType;
    const sameSource = a.provider === b.provider && a.accountId === b.accountId;
    let eventIdentity: EventIdentity = "unknown";
    let attemptIdentity: AttemptIdentity = "unknown";
    if (inScope && sameSource) {
        if (
            typeof a.externalEventId === "string" &&
            a.externalEventId.length > 0 &&
            typeof b.externalEventId === "string" &&
            b.externalEventId.length > 0
        ) {
            eventIdentity =
                a.externalEventId === b.externalEventId
                    ? sameMedia
                        ? "same-external-event"
                        : "external-identity-conflict"
                    : "different-external-events";
        }
        const devicesCompatible =
            !a.session?.deviceId ||
            !b.session?.deviceId ||
            a.session.deviceId === b.session.deviceId;
        if (
            sameMedia &&
            devicesCompatible &&
            a.attempt?.kind === "playback-attempt" &&
            b.attempt?.kind === "playback-attempt" &&
            a.attempt.namespace === b.attempt.namespace
        ) {
            attemptIdentity =
                a.attempt.id === b.attempt.id
                    ? "same-playback-attempt"
                    : "different-playback-attempts";
        }
    }
    const alignedClock =
        typeof a.clockDomain === "string" &&
        a.clockDomain.length > 0 &&
        a.clockDomain === b.clockDomain;
    const left = inScope ? intervalOf(a) : null;
    const right = inScope ? intervalOf(b) : null;
    const timingGaps: string[] = [];
    if (!inScope) timingGaps.push("scope-mismatch");
    if (inScope && !alignedClock) timingGaps.push("clock-domain-unverified");
    if (inScope && (!left || !right)) timingGaps.push("interval-evidence-missing");
    let relation: TemporalRelation = "unknown";
    let overlapMs: number | null = null;
    if (left && right && alignedClock) {
        overlapMs = Math.max(0, Math.min(left.end, right.end) - Math.max(left.start, right.start));
        const measured = left.basis === "session" && right.basis === "session";
        relation = measured
            ? overlapMs > 0
                ? "session-overlap"
                : "session-disjoint"
            : overlapMs > 0
              ? "estimated-overlap"
              : "estimated-disjoint";
    }
    return {
        eventIds: [a.id, b.id],
        mediaRelation: !inScope ? "out-of-scope" : sameMedia ? "same-media" : "cross-media",
        eventIdentity,
        attemptIdentity,
        timing: {
            relation,
            overlapMs,
            bases: [left?.basis ?? "unknown", right?.basis ?? "unknown"],
            timestampPrecisionsMs: [a.timestampPrecisionMs, b.timestampPrecisionMs],
            gaps: timingGaps,
        },
        automaticAction: "none",
    };
}

export function parseHistoryOverlapInput(raw: unknown): HistoryOverlapInput {
    const parsed = inputSchema.safeParse(raw);
    if (!parsed.success) throw new Error("invalid-audit-input");
    const data = parsed.data;
    const start = timestampMillis(data.scope.start);
    const end = timestampMillis(data.scope.end);
    if (end <= start || end - start > 31 * 86_400_000) throw new Error("invalid-audit-range");
    const ids = new Set<string>();
    for (const event of data.events) {
        if (ids.has(event.id)) throw new Error("duplicate-record-id");
        ids.add(event.id);
        if (event.userId !== data.scope.userId || event.workId !== data.scope.workId)
            throw new Error("invalid-audit-scope");
        if (
            event.session &&
            timestampMillis(event.session.end) <= timestampMillis(event.session.start)
        )
            throw new Error("invalid-session-interval");
        if (event.watchedAt !== null) {
            const point = timestampMillis(event.watchedAt);
            if (point < start || point >= end) throw new Error("event-outside-audit-range");
        } else if (
            event.session &&
            (timestampMillis(event.session.end) <= start ||
                timestampMillis(event.session.start) >= end)
        ) {
            throw new Error("event-outside-audit-range");
        }
    }
    return data;
}

export function auditHistoryOverlaps(raw: unknown) {
    const input = parseHistoryOverlapInput(raw);
    const events = [...input.events].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const gaps: string[] = [];
    const coverage = input.coverage;
    if (!coverage.complete) gaps.push("collection-declared-incomplete");
    if (coverage.expectedRecords === null || coverage.expectedRecords !== events.length)
        gaps.push("record-count-unverified");
    if (!coverage.stableSnapshot) gaps.push("snapshot-not-stable");
    const pages = new Set(coverage.receivedPages);
    if (
        coverage.expectedPages === null
            ? pages.size > 0
            : pages.size !== coverage.expectedPages ||
              coverage.receivedPages.length !== pages.size ||
              [...pages].some((page) => page > coverage.expectedPages!)
    )
        gaps.push("pagination-incomplete");

    const byMedia = new Map<string, { id: number; watchedAt: string }[]>();
    for (const [index, event] of events.entries()) {
        if (event.watchedAt === null) continue;
        const key = JSON.stringify([
            event.provider,
            event.accountId,
            event.mediaType,
            event.mediaId,
            event.clockDomain,
        ]);
        const group = byMedia.get(key) ?? [];
        group.push({ id: index, watchedAt: event.watchedAt });
        byMedia.set(key, group);
    }
    const candidateGroups: {
        eventIds: string[];
        evidence: "time-proximity-only";
        automaticAction: "none";
    }[] = [];
    const candidatePairs = new Set<string>();
    for (const group of byMedia.values()) {
        for (const burst of clusterBursts(group, input.candidateWindowHours)) {
            if (burst.entryIds.length < 2) continue;
            candidateGroups.push({
                eventIds: burst.entryIds.map((index) => events[index].id),
                evidence: "time-proximity-only",
                automaticAction: "none",
            });
            for (let i = 0; i < burst.entryIds.length; i++) {
                for (let j = i + 1; j < burst.entryIds.length; j++) {
                    candidatePairs.add(
                        [burst.entryIds[i], burst.entryIds[j]].sort((a, b) => a - b).join(":"),
                    );
                }
            }
        }
    }
    const pairs: HistoryOverlapPair[] = [];
    let pairsTruncated = false;
    let sessionOverlapPairs = 0;
    let estimatedOverlapPairs = 0;
    let unknownTimingPairs = 0;
    let identityConflicts = 0;
    let comparisons = 0;
    for (let i = 0; i < events.length; i++) {
        for (let j = i + 1; j < events.length; j++) {
            const pair = classifyHistoryPair(events[i], events[j]);
            comparisons++;
            if (pair.eventIdentity === "external-identity-conflict") identityConflicts++;
            if (pair.timing.relation === "session-overlap") sessionOverlapPairs++;
            if (pair.timing.relation === "estimated-overlap") estimatedOverlapPairs++;
            if (pair.timing.relation === "unknown") unknownTimingPairs++;
            const relevant =
                candidatePairs.has(`${i}:${j}`) ||
                pair.eventIdentity === "same-external-event" ||
                pair.eventIdentity === "external-identity-conflict" ||
                pair.attemptIdentity === "same-playback-attempt" ||
                pair.timing.relation === "session-overlap" ||
                pair.timing.relation === "estimated-overlap";
            if (relevant) {
                if (pairs.length < 500) pairs.push(pair);
                else pairsTruncated = true;
            }
        }
    }
    if (pairsTruncated) gaps.push("reported-pairs-truncated");
    if (identityConflicts > 0) gaps.push("external-identity-conflict");
    const allSessions =
        events.length > 1 &&
        events[0].clockDomain !== null &&
        events.every(
            (event) =>
                event.clockDomain === events[0].clockDomain &&
                intervalOf(event)?.basis === "session",
        );
    return {
        status: gaps.length ? ("incomplete" as const) : ("diagnostic-only" as const),
        scope: input.scope,
        sourceKind: input.scope.origin,
        realtimeCloudVerified: false,
        automaticAction: "none" as const,
        historyWrites: 0,
        duplicateDecision: "not-determined" as const,
        actualPlaybackOverlap:
            sessionOverlapPairs > 0
                ? "observed-in-supplied-sessions"
                : allSessions
                  ? "not-observed-in-supplied-sessions"
                  : "unknown",
        gaps,
        summary: {
            records: events.length,
            comparisons,
            sessionOverlapPairs,
            estimatedOverlapPairs,
            unknownTimingPairs,
            identityConflicts,
        },
        candidateGroups,
        pairs,
        pairsTruncated,
        limitations: [
            "仅分类显式提供的证据，本工具未独立验证输入来源、实际观看或云端当前状态。",
            "同一事件、同一播放尝试、时间聚类和区间相交是不同关系；均不自动授权合并、删除或拒收。",
            "估算受时间语义、精度、名义时长、暂停、拖动和倍速影响；估算不相交也不能证明实际不相交。",
            "仅在输入显式声明同一已对齐时钟域时比较区间；UTC标签或同一提供方本身不证明时钟已校准。",
            "同账户多端或同一播放的多个来源记录也可能相交；连接ID不等于单次播放尝试。",
            "仅支持至毫秒的ISO时间和整数毫秒精度；更细精度显式拒绝，不静默截断后报告不相交。",
        ],
    };
}
