import { isProxy } from "node:util/types";
import { z } from "zod";
import { rssBindingSchema } from "./rss-filter.js";
import { evaluateRssLifecycle, MAX_LIFECYCLE_EPISODES } from "./rss-lifecycle-rules.js";
import {
    fingerprintLifecyclePreview,
    lifecyclePreviewSchema,
} from "./rss-lifecycle-planning-rules.js";

export type RssLifecyclePreflightReason =
    | "invalid-input"
    | "policy-disabled"
    | "policy-revision-mismatch"
    | "suggestion-unbound"
    | "scope-mismatch"
    | "facts-scope-mismatch"
    | "mapping-ambiguous"
    | "candidate-not-pause"
    | "candidate-changed"
    | "protection-changed"
    | "time-invalid"
    | "local-window-expired";

export type RssLifecyclePreflightResult = {
    outcome: "offline-consistent-only" | "blocked";
    reasons: RssLifecyclePreflightReason[];
    readOnly: true;
    executionAllowed: false;
    remoteVerified: false;
    freshness: "unverified";
};

const positiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const seasonNumber = z.number().int().min(1).max(99);
const feedFingerprint = z.string().regex(/^[a-f0-9]{64}$/);

function validCalendarDay(value: string): boolean {
    const day = new Date(`${value.slice(0, 10)}T00:00:00.000Z`);
    return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value.slice(0, 10);
}
const utcPattern =
    /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?Z$/;
const airPattern =
    /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00)))?$/;
const utcIso = z
    .string()
    .max(24)
    .refine((value) => utcPattern.test(value) && validCalendarDay(value));
const airDate = z
    .union([
        z.date(),
        z
            .string()
            .max(29)
            .refine((value) => airPattern.test(value) && validCalendarDay(value)),
    ])
    .nullable();
const bindingSchema = rssBindingSchema;
const scopeSchema = z
    .object({
        draftId: positiveInteger,
        remoteTaskId: positiveInteger,
        binding: bindingSchema,
        feedFingerprint,
    })
    .strict();
const mappingSchema = z
    .object({
        remoteTaskId: positiveInteger,
        feedFingerprints: z.array(feedFingerprint).max(16),
        targets: z
            .array(
                z
                    .object({
                        draftId: positiveInteger,
                        tmdbId: positiveInteger,
                        season: seasonNumber,
                    })
                    .strict(),
            )
            .max(16),
    })
    .strict();

// 这是更窄的离线事实投影，不改变原规则对空外键等输入的处理能力。
const factsSchema = z
    .object({
        draftId: positiveInteger,
        binding: bindingSchema,
        show: z
            .object({
                id: positiveInteger,
                tmdbId: positiveInteger,
                lastSyncedAt: z.date().nullable(),
            })
            .strict()
            .nullable(),
        season: z
            .object({
                id: positiveInteger,
                showId: positiveInteger,
                seasonNumber,
                episodeCount: z.number().int().min(1).max(MAX_LIFECYCLE_EPISODES),
            })
            .strict()
            .nullable(),
        episodes: z
            .array(
                z
                    .object({
                        id: positiveInteger,
                        seasonId: positiveInteger,
                        episodeNumber: z.number().int().min(1).max(MAX_LIFECYCLE_EPISODES),
                        airDate,
                        watchedAt: z.date().nullable(),
                        unknownWatchDate: z.boolean(),
                    })
                    .strict(),
            )
            .max(MAX_LIFECYCLE_EPISODES),
        resetAt: z.date().nullable(),
        sync: z
            .object({
                status: z.string().min(1).max(100),
                lastSyncAt: z.date().nullable(),
                // 原规则只使用是否为空；本入口只接收有界的失败作品 ID 列表。
                failedShows: z.array(positiveInteger).max(MAX_LIFECYCLE_EPISODES),
                hasError: z.boolean(),
            })
            .strict()
            .nullable(),
        exclusions: z
            .array(
                z
                    .object({
                        mode: z.string().min(1).max(100),
                        deferUntil: z.date().nullable(),
                    })
                    .strict(),
            )
            .max(256),
        deleteQueued: z.boolean(),
    })
    .strict();

const previewSchema = lifecyclePreviewSchema
    .extend({
        draftId: positiveInteger,
        evaluatedAt: utcIso,
        evidence: lifecyclePreviewSchema.shape.evidence
            .extend({
                lastAirDate: utcIso.nullable(),
                bufferUntil: utcIso.nullable(),
                resetAt: utcIso.nullable(),
                lastSyncAt: utcIso.nullable(),
                metadataUpdatedAt: utcIso.nullable(),
            })
            .strict(),
    })
    .strict();
const snapshotSchema = z
    .object({
        capturedAt: utcIso,
        policy: z
            .object({
                draftId: positiveInteger,
                mode: z.literal("dry-run"),
                enabled: z.boolean(),
                revision: positiveInteger,
                executionAllowed: z.literal(false),
            })
            .strict(),
        scope: scopeSchema.nullable(),
        taskMappings: z.array(mappingSchema).max(64).nullable(),
        facts: factsSchema,
    })
    .strict();
const inputSchema = z
    .object({
        now: z.date(),
        maxLocalAgeMs: positiveInteger,
        recommendation: z
            .object({
                check: z
                    .object({
                        policyRevision: positiveInteger,
                        decision: z.enum(["pause-candidate", "keep", "blocked", "error"]),
                        preview: previewSchema.nullable(),
                        errorCode: z.string().min(1).max(100).nullable(),
                        startedAt: utcIso,
                        createdAt: utcIso,
                    })
                    .strict(),
                scopeAtCheck: scopeSchema.nullable(),
            })
            .strict(),
        before: snapshotSchema,
        after: snapshotSchema,
    })
    .strict();
type PauseScope = z.infer<typeof scopeSchema>;

// 先复制普通数据 + 原生 Date，再运行 schema；不触发 getter 或 toJSON 回调。
// 限额约束复制结果和后续计算，不是任意 JS 对象的入口资源硬上限：
// Reflect.ownKeys 仍需完整枚举自有键，超宽对象的反射成本不受节点限额控制。
// 仅用于上游已限制尺寸的内部快照，不能代替外部输入的字节上限。
function copyBoundedData(input: unknown): unknown {
    let nodes = 0;
    let characters = 0;
    const ancestors = new WeakSet<object>();
    function copy(value: unknown, depth: number): unknown {
        if (++nodes > 40_000 || depth > 12) throw new Error();
        if (value === null || typeof value === "boolean") return value;
        if (typeof value === "number" && Number.isFinite(value)) return value;
        if (typeof value === "string") {
            characters += value.length;
            if (value.length > 512 || characters > 500_000) throw new Error();
            return value;
        }
        if (typeof value !== "object" || value === null || isProxy(value)) throw new Error();
        const prototype = Object.getPrototypeOf(value);
        if (prototype === Date.prototype) {
            if (Reflect.ownKeys(value).length) throw new Error();
            const timestamp = Date.prototype.getTime.call(value);
            if (!Number.isFinite(timestamp)) throw new Error();
            return new Date(timestamp);
        }
        const array = Array.isArray(value);
        if (prototype !== (array ? Array.prototype : Object.prototype) || ancestors.has(value))
            throw new Error();
        if (array && (value as unknown[]).length > 1000) throw new Error();
        const keys = Reflect.ownKeys(value);
        if (keys.length > (array ? (value as unknown[]).length + 1 : 32)) throw new Error();
        ancestors.add(value);
        let result: unknown;
        if (array) {
            const length = (value as unknown[]).length;
            if (keys.length !== length + 1) throw new Error();
            const items: unknown[] = [];
            for (let i = 0; i < length; i++) {
                const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
                if (!descriptor?.enumerable || !("value" in descriptor)) throw new Error();
                items.push(copy(descriptor.value, depth + 1));
            }
            result = items;
        } else {
            const record: Record<string, unknown> = Object.create(null);
            for (const key of keys) {
                if (typeof key !== "string" || key.length > 100 || key === "__proto__")
                    throw new Error();
                const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
                if (!descriptor.enumerable || !("value" in descriptor)) throw new Error();
                record[key] = copy(descriptor.value, depth + 1);
            }
            result = record;
        }
        ancestors.delete(value);
        return result;
    }
    return copy(input, 0);
}

function finish(reasons: Iterable<RssLifecyclePreflightReason>): RssLifecyclePreflightResult {
    const list = [...reasons];
    return {
        outcome: list.length ? "blocked" : "offline-consistent-only",
        reasons: list,
        readOnly: true,
        executionAllowed: false,
        remoteVerified: false,
        freshness: "unverified",
    };
}
const sameBinding = (a: PauseScope["binding"], b: PauseScope["binding"]) =>
    JSON.stringify(a) === JSON.stringify(b);
const singleSeason = (binding: PauseScope["binding"]) =>
    binding.confirmSingleSeasonFeed &&
    binding.episodeStart === undefined &&
    binding.episodeEnd === undefined;
const sameScope = (a: PauseScope, b: PauseScope) =>
    a.draftId === b.draftId &&
    a.remoteTaskId === b.remoteTaskId &&
    a.feedFingerprint === b.feedFingerprint &&
    sameBinding(a.binding, b.binding);
const milliseconds = (iso: string) => new Date(iso).getTime();

/**
 * 只核对调用方声明的离线数据。映射完整性、历史来源、真实新鲜度和观测间隔内的变化
 * 均无法认证；成功不是执行资格，不提供动作，也不替代远程复核或事务保证。
 * 仅接收上游已限制尺寸的内部快照，不为任意超宽对象提供处理成本硬上限。
 */
export function evaluateRssLifecyclePreflight(input: unknown): RssLifecyclePreflightResult {
    try {
        const parsed = inputSchema.safeParse(copyBoundedData(input));
        if (!parsed.success) return finish(["invalid-input"]);
        const { now, maxLocalAgeMs, recommendation, before, after } = parsed.data;
        const { check, scopeAtCheck } = recommendation;
        const { preview } = check;
        const reasons = new Set<RssLifecyclePreflightReason>();
        if (!before.policy.enabled || !after.policy.enabled) reasons.add("policy-disabled");
        if (
            check.policyRevision !== before.policy.revision ||
            before.policy.revision !== after.policy.revision
        )
            reasons.add("policy-revision-mismatch");
        if (!scopeAtCheck) reasons.add("suggestion-unbound");
        if (
            check.decision !== "pause-candidate" ||
            check.errorCode !== null ||
            !preview ||
            preview.decision !== "pause-candidate" ||
            preview.reasons.length
        )
            reasons.add("candidate-not-pause");

        for (const snapshot of [before, after]) {
            const { scope, facts, taskMappings } = snapshot;
            if (!scope) {
                reasons.add("scope-mismatch");
            } else {
                if (
                    !singleSeason(scope.binding) ||
                    (scopeAtCheck &&
                        (!singleSeason(scopeAtCheck.binding) || !sameScope(scopeAtCheck, scope))) ||
                    scope.draftId !== snapshot.policy.draftId ||
                    (preview && scope.draftId !== preview.draftId)
                )
                    reasons.add("scope-mismatch");
                if (
                    facts.draftId !== scope.draftId ||
                    !singleSeason(facts.binding) ||
                    !sameBinding(facts.binding, scope.binding) ||
                    !facts.show ||
                    !facts.season ||
                    facts.show.tmdbId !== scope.binding.tmdbId ||
                    facts.season.showId !== facts.show.id ||
                    facts.season.seasonNumber !== scope.binding.season ||
                    facts.episodes.some((episode) => episode.seasonId !== facts.season!.id)
                )
                    reasons.add("facts-scope-mismatch");
                const mapping = taskMappings?.[0];
                const target = mapping?.targets[0];
                if (
                    !taskMappings ||
                    taskMappings.length !== 1 ||
                    !mapping ||
                    mapping.remoteTaskId !== scope.remoteTaskId ||
                    mapping.feedFingerprints.length !== 1 ||
                    mapping.feedFingerprints[0] !== scope.feedFingerprint ||
                    mapping.targets.length !== 1 ||
                    !target ||
                    target.draftId !== scope.draftId ||
                    target.tmdbId !== scope.binding.tmdbId ||
                    target.season !== scope.binding.season
                )
                    reasons.add("mapping-ambiguous");
            }
        }
        if (
            before.facts.show?.id !== after.facts.show?.id ||
            before.facts.season?.id !== after.facts.season?.id
        )
            reasons.add("facts-scope-mismatch");
        const protections = (facts: z.infer<typeof factsSchema>) =>
            JSON.stringify(
                facts.exclusions
                    .map((entry) =>
                        JSON.stringify([entry.mode, entry.deferUntil?.toISOString() ?? null]),
                    )
                    .sort(),
            );
        if (
            protections(before.facts) !== protections(after.facts) ||
            before.facts.deleteQueued !== after.facts.deleteQueued
        )
            reasons.add("protection-changed");

        const nowMs = now.getTime();
        const collectionTime = (value: number | null, evaluatedAt?: number) => {
            if (
                value === null ||
                value > nowMs ||
                (evaluatedAt !== undefined && value > evaluatedAt)
            )
                reasons.add("time-invalid");
            if (value !== null && nowMs - value > maxLocalAgeMs)
                reasons.add("local-window-expired");
        };
        const timeline = [
            check.startedAt,
            ...(preview ? [preview.evaluatedAt] : []),
            check.createdAt,
            before.capturedAt,
            after.capturedAt,
        ].map(milliseconds);
        timeline.forEach((value, index) => {
            collectionTime(value);
            if (value > (timeline[index + 1] ?? nowMs)) reasons.add("time-invalid");
        });
        if (preview) {
            const oldTime = milliseconds(preview.evaluatedAt);
            for (const value of [preview.evidence.lastSyncAt, preview.evidence.metadataUpdatedAt])
                collectionTime(value === null ? null : milliseconds(value), oldTime);
            const fingerprint = fingerprintLifecyclePreview(preview);
            for (const snapshot of [before, after]) {
                // 在采集时刻和旧建议原评估时刻各重算一次，共四次；不重写完播/保护逻辑。
                for (const evaluatedAt of [milliseconds(snapshot.capturedAt), oldTime]) {
                    collectionTime(
                        snapshot.facts.show?.lastSyncedAt?.getTime() ?? null,
                        evaluatedAt,
                    );
                    collectionTime(snapshot.facts.sync?.lastSyncAt?.getTime() ?? null, evaluatedAt);
                    const current = evaluateRssLifecycle(snapshot.facts, new Date(evaluatedAt));
                    for (const value of [
                        current.evidence.lastSyncAt,
                        current.evidence.metadataUpdatedAt,
                    ])
                        collectionTime(value === null ? null : milliseconds(value), evaluatedAt);
                    if (current.decision !== "pause-candidate" || current.reasons.length)
                        reasons.add("candidate-not-pause");
                    if (fingerprintLifecyclePreview(current) !== fingerprint)
                        reasons.add("candidate-changed");
                }
            }
        }
        return finish(reasons);
    } catch {
        // 既不输出输入、schema issues，也不输出任何底层异常文本。
        return finish(["invalid-input"]);
    }
}
