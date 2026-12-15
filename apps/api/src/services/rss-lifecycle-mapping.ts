import { Buffer } from "node:buffer";
import { z } from "zod";

const reasonOrder = [
    "task-rows-unknown",
    "draft-rows-unknown",
    "coverage-not-caller-declared-complete",
    "coverage-data-conflict",
    "context-unknown",
    "context-mismatch",
    "feed-identity-unknown",
    "feed-identity-mismatch",
    "source-composition-unsupported",
    "source-batch-unknown",
    "source-batch-mismatch",
    "task-row-count-not-one",
    "draft-link-count-not-one",
    "duplicate-task-id",
    "duplicate-draft-id",
    "subject-mismatch",
    "feeds-unknown",
    "feed-count-not-one",
    "duplicate-feed-occurrence",
    "task-targets-unknown",
    "target-basis-unavailable",
    "target-count-not-one",
    "duplicate-target-occurrence",
    "multiple-works",
    "multiple-seasons",
    "draft-binding-unknown",
    "single-season-unconfirmed",
    "episode-range-out-of-scope",
    "feed-mismatch",
    "target-mismatch",
] as const;

type MaterialReason = (typeof reasonOrder)[number];
export type RssLifecycleMappingReason = "invalid-input" | MaterialReason;

export type RssLifecycleMappingResult = {
    outcome: "offline-mapping-material-consistent-only" | "mapping-material-gaps" | "invalid-input";
    reasons: RssLifecycleMappingReason[];
    evidence: {
        claimBasis: "caller-declared-only";
        taskRowCount: number | null;
        draftRowCount: number | null;
        feedOccurrenceCount: number | null;
        targetOccurrenceCount: number | null;
    } | null;
    readOnly: true;
    executionAllowed: false;
    remoteVerified: false;
    freshness: "unverified";
};

const maxWireBytes = 65_536;
const positiveInteger = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const taskId = z.number().int().min(1).max(2_147_483_647);
const season = z.number().int().min(1).max(99);
const episode = z.number().int().min(1).max(9_999);
const fingerprint = z
    .string()
    .length(64)
    .regex(/^[a-f0-9]{64}$/);
const coverage = z.enum(["caller-declared-complete", "partial", "unknown"]);
const contextSchema = z
    .object({
        userNamespace: fingerprint.nullable(),
        connectionIdentity: fingerprint.nullable(),
        connectionGeneration: positiveInteger.nullable(),
    })
    .strict();
const feedIdentitySchema = z
    .object({
        domain: fingerprint.nullable(),
        method: z.enum(["sha256-exact-feed-utf8-v1", "hmac-sha256-exact-feed-utf8-v1", "unknown"]),
    })
    .strict();
const sourceSchema = z
    .object({
        composition: z.enum(["single-list", "composite", "unknown"]),
        batchTag: fingerprint.nullable(),
    })
    .strict();
const targetSchema = z.object({ tmdbId: positiveInteger, season }).strict();
const episodeRangeSchema = z
    .object({ start: episode, end: episode })
    .strict()
    .refine((range) => range.end >= range.start && range.end - range.start < 200);
const bindingSchema = z
    .object({
        tmdbId: positiveInteger,
        season,
        confirmSingleSeasonFeed: z.boolean(),
        episodeRange: episodeRangeSchema.nullable(),
    })
    .strict();
const taskRowSchema = z
    .object({
        remoteTaskId: taskId,
        context: contextSchema,
        source: sourceSchema,
        feedIdentity: feedIdentitySchema,
        feedCoverage: coverage,
        feedFingerprints: z.array(fingerprint.nullable()).max(16).nullable(),
        targetBasis: z.enum(["caller-declared-task-scope", "local-draft-only", "unknown"]),
        targetCoverage: coverage,
        targets: z.array(targetSchema.nullable()).max(16).nullable(),
    })
    .strict();
const draftRowSchema = z
    .object({
        draftId: positiveInteger,
        remoteTaskId: taskId.nullable(),
        context: contextSchema,
        feedIdentity: feedIdentitySchema,
        feedFingerprint: fingerprint.nullable(),
        binding: bindingSchema.nullable(),
    })
    .strict();
const inputSchema = z
    .object({
        schemaVersion: z.literal(1),
        subject: z
            .object({
                draftId: positiveInteger,
                remoteTaskId: taskId,
                context: contextSchema,
            })
            .strict(),
        feedIdentity: feedIdentitySchema,
        taskSource: sourceSchema,
        callerClaims: z
            .object({
                allTaskOccurrencesForSubject: coverage,
                allDraftLinksForSubject: coverage,
            })
            .strict(),
        taskRows: z.array(taskRowSchema).max(64).nullable(),
        draftRows: z.array(draftRowSchema).max(64).nullable(),
    })
    .strict();

type MappingInput = z.infer<typeof inputSchema>;
type Coverage = z.infer<typeof coverage>;
type Reasons = Set<MaterialReason>;

function result(
    outcome: RssLifecycleMappingResult["outcome"],
    reasons: RssLifecycleMappingReason[],
    evidence: RssLifecycleMappingResult["evidence"],
): RssLifecycleMappingResult {
    return {
        outcome,
        reasons,
        evidence,
        readOnly: true,
        executionAllowed: false,
        remoteVerified: false,
        freshness: "unverified",
    };
}

function invalidInput(): RssLifecycleMappingResult {
    return result("invalid-input", ["invalid-input"], null);
}

function checkCoverage(value: Coverage, unknown: boolean, reasons: Reasons): void {
    if (value !== "caller-declared-complete") {
        reasons.add("coverage-not-caller-declared-complete");
    } else if (unknown) {
        reasons.add("coverage-data-conflict");
    }
}

function checkComponent<T extends string | number>(
    values: readonly (T | null)[],
    unknownReason: MaterialReason,
    mismatchReason: MaterialReason,
    reasons: Reasons,
): void {
    let firstKnown: T | null = null;
    for (const value of values) {
        if (value === null) {
            reasons.add(unknownReason);
        } else if (firstKnown === null) {
            firstKnown = value;
        } else if (value !== firstKnown) {
            reasons.add(mismatchReason);
        }
    }
}

function diagnose(input: MappingInput): RssLifecycleMappingResult {
    const reasons: Reasons = new Set();
    const { taskRows, draftRows } = input;
    // 空数组仅用于遍历未知集合；证据中的未知基数始终保留 null。
    const tasks = taskRows ?? [];
    const drafts = draftRows ?? [];
    if (taskRows === null) reasons.add("task-rows-unknown");
    else if (taskRows.length !== 1) reasons.add("task-row-count-not-one");
    if (draftRows === null) reasons.add("draft-rows-unknown");
    else if (draftRows.length !== 1) reasons.add("draft-link-count-not-one");
    checkCoverage(input.callerClaims.allTaskOccurrencesForSubject, taskRows === null, reasons);
    checkCoverage(input.callerClaims.allDraftLinksForSubject, draftRows === null, reasons);

    const contexts = [input.subject.context, ...tasks.map((row) => row.context)];
    contexts.push(...drafts.map((row) => row.context));
    for (const component of [
        "userNamespace",
        "connectionIdentity",
        "connectionGeneration",
    ] as const) {
        checkComponent<string | number>(
            contexts.map((context) => context[component]),
            "context-unknown",
            "context-mismatch",
            reasons,
        );
    }

    const identities = [input.feedIdentity, ...tasks.map((row) => row.feedIdentity)];
    identities.push(...drafts.map((row) => row.feedIdentity));
    checkComponent(
        identities.map((identity) => identity.domain),
        "feed-identity-unknown",
        "feed-identity-mismatch",
        reasons,
    );
    checkComponent(
        identities.map((identity) => (identity.method === "unknown" ? null : identity.method)),
        "feed-identity-unknown",
        "feed-identity-mismatch",
        reasons,
    );
    const comparableFeeds =
        !reasons.has("feed-identity-unknown") && !reasons.has("feed-identity-mismatch");

    const sources = [input.taskSource, ...tasks.map((row) => row.source)];
    if (sources.some((source) => source.composition !== "single-list")) {
        reasons.add("source-composition-unsupported");
    }
    checkComponent(
        sources.map((source) => source.batchTag),
        "source-batch-unknown",
        "source-batch-mismatch",
        reasons,
    );

    let feedOccurrenceCount: number | null = taskRows === null ? null : 0;
    let targetOccurrenceCount: number | null = taskRows === null ? null : 0;
    // Set/Map 只用于诊断重复；原始出现次数绝不按唯一值重算。
    const taskIds = new Set<number>();
    const draftIds = new Set<number>();
    const feeds = new Set<string>();
    const targets = new Map<number, Set<number>>();
    for (const row of tasks) {
        if (taskIds.has(row.remoteTaskId)) reasons.add("duplicate-task-id");
        taskIds.add(row.remoteTaskId);
        if (row.remoteTaskId !== input.subject.remoteTaskId) reasons.add("subject-mismatch");

        const unknownFeeds =
            row.feedFingerprints === null || row.feedFingerprints.some((value) => value === null);
        if (unknownFeeds) reasons.add("feeds-unknown");
        checkCoverage(row.feedCoverage, unknownFeeds, reasons);
        if (row.feedFingerprints === null) {
            feedOccurrenceCount = null;
        } else {
            if (feedOccurrenceCount !== null) feedOccurrenceCount += row.feedFingerprints.length;
            for (const value of row.feedFingerprints) {
                if (value === null || !comparableFeeds) continue;
                if (feeds.has(value)) reasons.add("duplicate-feed-occurrence");
                feeds.add(value);
            }
        }

        const unknownTargets = row.targets === null || row.targets.some((value) => value === null);
        if (unknownTargets) reasons.add("task-targets-unknown");
        checkCoverage(row.targetCoverage, unknownTargets, reasons);
        if (row.targetBasis !== "caller-declared-task-scope") {
            reasons.add("target-basis-unavailable");
        }
        if (row.targets === null) {
            targetOccurrenceCount = null;
        } else {
            if (targetOccurrenceCount !== null) targetOccurrenceCount += row.targets.length;
            for (const value of row.targets) {
                if (value === null) continue;
                const seasons = targets.get(value.tmdbId) ?? new Set<number>();
                if (seasons.has(value.season)) reasons.add("duplicate-target-occurrence");
                seasons.add(value.season);
                if (seasons.size > 1) reasons.add("multiple-seasons");
                targets.set(value.tmdbId, seasons);
            }
        }
    }
    if (targets.size > 1) reasons.add("multiple-works");
    if (feedOccurrenceCount !== null && feedOccurrenceCount !== 1) {
        reasons.add("feed-count-not-one");
    }
    if (targetOccurrenceCount !== null && targetOccurrenceCount !== 1) {
        reasons.add("target-count-not-one");
    }

    for (const row of drafts) {
        if (draftIds.has(row.draftId)) reasons.add("duplicate-draft-id");
        draftIds.add(row.draftId);
        if (
            row.draftId !== input.subject.draftId ||
            row.remoteTaskId !== input.subject.remoteTaskId
        ) {
            reasons.add("subject-mismatch");
        }
        if (row.feedFingerprint === null) reasons.add("feeds-unknown");
        if (row.binding === null) {
            reasons.add("draft-binding-unknown");
        } else {
            if (!row.binding.confirmSingleSeasonFeed) reasons.add("single-season-unconfirmed");
            if (row.binding.episodeRange !== null) reasons.add("episode-range-out-of-scope");
        }
    }

    const task = tasks[0];
    const draft = drafts[0];
    if (
        tasks.length === 1 &&
        drafts.length === 1 &&
        task &&
        draft &&
        !reasons.has("subject-mismatch") &&
        !reasons.has("context-unknown") &&
        !reasons.has("context-mismatch") &&
        comparableFeeds &&
        !reasons.has("source-composition-unsupported") &&
        !reasons.has("source-batch-unknown") &&
        !reasons.has("source-batch-mismatch")
    ) {
        const feed = task.feedFingerprints?.[0];
        if (
            task.feedFingerprints?.length === 1 &&
            feed !== null &&
            feed !== undefined &&
            draft.feedFingerprint !== null &&
            feed !== draft.feedFingerprint
        ) {
            reasons.add("feed-mismatch");
        }
        const target = task.targets?.[0];
        if (
            task.targets?.length === 1 &&
            target &&
            task.targetBasis === "caller-declared-task-scope" &&
            draft.binding !== null &&
            (target.tmdbId !== draft.binding.tmdbId || target.season !== draft.binding.season)
        ) {
            reasons.add("target-mismatch");
        }
    }

    const orderedReasons = reasonOrder.filter((reason) => reasons.has(reason));
    return result(
        orderedReasons.length === 0
            ? "offline-mapping-material-consistent-only"
            : "mapping-material-gaps",
        orderedReasons,
        {
            claimBasis: "caller-declared-only",
            taskRowCount: taskRows === null ? null : taskRows.length,
            draftRowCount: draftRows === null ? null : draftRows.length,
            feedOccurrenceCount,
            targetOccurrenceCount,
        },
    );
}

function hasPrototypeKey(value: unknown): boolean {
    const pending = [value];
    while (pending.length) {
        const current = pending.pop();
        if (current === null || typeof current !== "object") continue;
        for (const key of Object.keys(current)) {
            if (Object.hasOwn(Object.prototype, key)) return true;
            pending.push((current as Record<string, unknown>)[key]);
        }
    }
    return false;
}

export function evaluateRssLifecycleMapping(input: unknown): RssLifecycleMappingResult {
    // 不反射非字符串输入，因此对象、访问器和 Proxy 都不能在入口执行回调。
    if (typeof input !== "string") return invalidInput();
    try {
        // 仅限制已分配字符串的解析前规模，不承诺总内存、栈或耗时硬界。
        if (input.length > maxWireBytes || Buffer.byteLength(input, "utf8") > maxWireBytes) {
            return invalidInput();
        }
        const parsed: unknown = JSON.parse(input);
        // 紧凑无损往返 wire 检查；允许可保留的键顺序，并非通用 canonical JSON。
        if (JSON.stringify(parsed) !== input) return invalidInput();
        // 仅遍历解析后的有界 JSON，额外拒绝可能被 schema 特殊处理的原型键。
        if (hasPrototypeKey(parsed)) return invalidInput();
        const validated = inputSchema.safeParse(parsed);
        if (!validated.success) return invalidInput();
        return diagnose(validated.data);
    } catch {
        return invalidInput();
    }
}
