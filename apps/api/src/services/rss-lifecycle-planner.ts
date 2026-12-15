import { and, asc, desc, eq, lte, sql } from "drizzle-orm";
import {
    getDb,
    rssDrafts,
    rssLifecycleChecks,
    rssLifecyclePolicies,
    type Db,
} from "@trakt-dashboard/db";
import type {
    RssLifecycleCheck,
    RssLifecycleCheckResult,
    RssLifecycleManagement,
    RssLifecyclePolicy,
    RssLifecyclePreview,
} from "@trakt-dashboard/types";
import { RssError } from "./rss.js";
import { previewRssLifecycle } from "./rss-lifecycle.js";
import {
    fingerprintLifecyclePreview,
    hashLifecycleEvidence,
    isRssLifecycleWorkerEnabled,
    lifecyclePreviewSchema,
    rssLifecyclePolicySchema,
} from "./rss-lifecycle-planning-rules.js";

const policies = rssLifecyclePolicies;
const checks = rssLifecycleChecks;
type PolicyRow = typeof policies.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
const policyFields = {
    draftId: policies.draftId,
    enabled: policies.enabled,
    intervalMinutes: policies.intervalMinutes,
    revision: policies.revision,
    checkSequence: policies.checkSequence,
    lastFingerprint: policies.lastFingerprint,
    lastStartedAt: policies.lastStartedAt,
    lastCheckedAt: policies.lastCheckedAt,
    lastOutcome: policies.lastOutcome,
    nextRunAt: policies.nextRunAt,
    updatedAt: policies.updatedAt,
};
function policyDto(draftId: number, row: PolicyRow | undefined): RssLifecyclePolicy {
    if (
        row &&
        (!Number.isInteger(row.revision) ||
            row.revision < 1 ||
            ![null, "recorded", "unchanged", "error"].includes(row.lastOutcome))
    )
        throw new RssError(502, "本地巡检策略状态无效");
    return {
        draftId,
        mode: "dry-run",
        enabled: row?.enabled ?? false,
        intervalMinutes: row?.intervalMinutes ?? 60,
        revision: row?.revision ?? 0,
        workerEnabled: isRssLifecycleWorkerEnabled(),
        executionAllowed: false,
        nextRunAt: row?.enabled ? row.nextRunAt.toISOString() : null,
        lastCheckedAt: row?.lastCheckedAt?.toISOString() ?? null,
        lastOutcome: (row?.lastOutcome ?? null) as RssLifecyclePolicy["lastOutcome"],
    };
}
async function ownedDraft(tx: Tx, userId: number, draftId: number, lock = false) {
    const query = tx
        .select({
            id: rssDrafts.id,
            updatedAt: sql<string>`extract(epoch from ${rssDrafts.updatedAt})::text`,
            bindingDigest: sql<string>`md5(${rssDrafts.binding}::text)`,
        })
        .from(rssDrafts)
        .where(and(eq(rssDrafts.userId, userId), eq(rssDrafts.id, draftId)))
        .limit(1);
    const [row] = await (lock ? query.for("update") : query);
    if (!row) throw new RssError(404, "RSS草稿不存在");
    return row;
}
export async function getRssLifecycleManagement(
    userId: number,
    draftId: number,
): Promise<RssLifecycleManagement> {
    return getDb().transaction(
        async (tx) => {
            await ownedDraft(tx, userId, draftId);
            const [row] = await tx
                .select(policyFields)
                .from(policies)
                .where(eq(policies.draftId, draftId));
            const recent = await tx
                .select({
                    id: checks.id,
                    sequence: checks.sequence,
                    policyRevision: checks.policyRevision,
                    decision: checks.decision,
                    preview: checks.preview,
                    errorCode: checks.errorCode,
                    trigger: checks.trigger,
                    startedAt: checks.startedAt,
                    createdAt: checks.createdAt,
                    previewIsObject: sql<boolean>`jsonb_typeof(${checks.preview}) = 'object'`,
                })
                .from(checks)
                .where(eq(checks.draftId, draftId))
                .orderBy(desc(checks.sequence))
                .limit(10);
            const records: RssLifecycleCheck[] = recent.map((check) => {
                const parsed =
                    check.previewIsObject === true
                        ? lifecyclePreviewSchema.safeParse(check.preview)
                        : null;
                const validError =
                    check.decision === "error" &&
                    check.preview === null &&
                    check.errorCode === "preview-read-failed";
                if (
                    !validError &&
                    (!parsed?.success ||
                        parsed.data.draftId !== draftId ||
                        parsed.data.decision !== check.decision ||
                        check.errorCode !== null)
                )
                    throw new RssError(502, "本地巡检记录无效，未返回旧候选");
                if (check.trigger !== "manual" && check.trigger !== "scheduled")
                    throw new RssError(502, "本地巡检来源无效");
                return {
                    id: check.id,
                    sequence: check.sequence,
                    policyRevision: check.policyRevision,
                    decision: validError ? "error" : parsed!.data!.decision,
                    preview: validError ? null : parsed!.data!,
                    errorCode: validError ? "preview-read-failed" : null,
                    trigger: check.trigger,
                    startedAt: check.startedAt.toISOString(),
                    createdAt: check.createdAt.toISOString(),
                };
            });
            return { policy: policyDto(draftId, row), checks: records };
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
    );
}
export async function saveRssLifecyclePolicy(
    userId: number,
    draftId: number,
    input: unknown,
): Promise<RssLifecyclePolicy> {
    const parsed = rssLifecyclePolicySchema.parse(input);
    return getDb().transaction(async (tx) => {
        // All writers lock the owner-scoped draft first, then its policy, including first creation.
        await ownedDraft(tx, userId, draftId, true);
        const [previous] = await tx
            .select(policyFields)
            .from(policies)
            .where(eq(policies.draftId, draftId))
            .for("update");
        if ((previous?.revision ?? 0) !== parsed.expectedRevision)
            throw new RssError(409, "策略已变化，请重新载入后决定");
        if (
            previous &&
            previous.enabled === parsed.enabled &&
            previous.intervalMinutes === parsed.intervalMinutes
        )
            return policyDto(draftId, previous);
        const now = sql`statement_timestamp()`;
        const values = {
            enabled: parsed.enabled,
            intervalMinutes: parsed.intervalMinutes,
            revision: parsed.expectedRevision + 1,
            lastFingerprint: null,
            lastStartedAt: null,
            lastCheckedAt: null,
            lastOutcome: null,
            nextRunAt: now,
            updatedAt: now,
        };
        const [row] = previous
            ? await tx.update(policies).set(values).where(eq(policies.draftId, draftId)).returning()
            : await tx
                  .insert(policies)
                  .values({ draftId, ...values })
                  .returning();
        return policyDto(draftId, row);
    });
}

export async function recordRssLifecycleCheck(
    userId: number,
    draftId: number,
    trigger: "manual" | "scheduled" = "manual",
): Promise<RssLifecycleCheckResult> {
    if (trigger === "scheduled" && !isRssLifecycleWorkerEnabled())
        return { outcome: "superseded", executionAllowed: false };
    const db = getDb();
    const [target] = await db
        .select({
            revision: policies.revision,
            enabled: policies.enabled,
            draftUpdatedAt: sql<string>`extract(epoch from ${rssDrafts.updatedAt})::text`,
            bindingDigest: sql<string>`md5(${rssDrafts.binding}::text)`,
            // Keep database microseconds; JavaScript Date would collapse distinct starts in one millisecond.
            startedAt: sql<string>`statement_timestamp()::text`,
        })
        .from(rssDrafts)
        .leftJoin(policies, eq(policies.draftId, rssDrafts.id))
        .where(and(eq(rssDrafts.userId, userId), eq(rssDrafts.id, draftId)))
        .limit(1);
    if (!target) throw new RssError(404, "RSS草稿不存在");
    if (!target.enabled || target.revision === null)
        throw new RssError(409, "本草稿尚未开启本地建议记录");
    let preview: RssLifecyclePreview | null = null;
    let errorCode: "preview-read-failed" | null = null;
    try {
        const parsed = lifecyclePreviewSchema.parse(await previewRssLifecycle(userId, draftId));
        if (parsed.draftId !== draftId) throw new Error("mismatched local preview identity");
        preview = parsed;
    } catch {
        // No raw database, provider or credential error is persisted or logged.
        errorCode = "preview-read-failed";
    }
    const fingerprint = hashLifecycleEvidence(
        JSON.stringify({
            version: 1,
            binding: target.bindingDigest,
            evidence: preview ? fingerprintLifecyclePreview(preview) : errorCode,
        }),
    );
    return db.transaction(async (tx) => {
        if (trigger === "scheduled" && !isRssLifecycleWorkerEnabled())
            return { outcome: "superseded", executionAllowed: false };
        const draft = await ownedDraft(tx, userId, draftId, true);
        const [current] = await tx
            .select({
                ...policyFields,
                superseded: sql<boolean>`coalesce(${policies.lastStartedAt} >= ${target.startedAt}::timestamptz, false)`,
            })
            .from(policies)
            .where(eq(policies.draftId, draftId))
            .for("update");
        if (
            !current?.enabled ||
            current.revision !== target.revision ||
            draft.bindingDigest !== target.bindingDigest ||
            draft.updatedAt !== target.draftUpdatedAt ||
            current.superseded
        )
            return { outcome: "superseded", executionAllowed: false };
        const changed = current.lastFingerprint !== fingerprint;
        const now = sql`statement_timestamp()`;
        if (changed)
            await tx.insert(checks).values({
                draftId,
                sequence: current.checkSequence + 1,
                policyRevision: current.revision,
                fingerprint,
                decision: preview?.decision ?? "error",
                preview,
                errorCode,
                trigger,
                startedAt: sql`${target.startedAt}::timestamptz`,
                createdAt: now,
            });
        await tx
            .update(policies)
            .set({
                checkSequence: current.checkSequence + (changed ? 1 : 0),
                lastFingerprint: fingerprint,
                lastStartedAt: sql`${target.startedAt}::timestamptz`,
                lastCheckedAt: now,
                lastOutcome: errorCode ? "error" : changed ? "recorded" : "unchanged",
                nextRunAt: sql`statement_timestamp() + ${current.intervalMinutes} * interval '1 minute'`,
                updatedAt: now,
            })
            .where(eq(policies.draftId, draftId));
        return { outcome: changed ? "recorded" : "unchanged", executionAllowed: false };
    });
}

export async function runDueRssLifecycleChecks() {
    const counts = {
        workerEnabled: isRssLifecycleWorkerEnabled(),
        examined: 0,
        recorded: 0,
        unchanged: 0,
        superseded: 0,
        failed: 0,
        executionAllowed: false as const,
    };
    if (!counts.workerEnabled) return counts;
    const due = await getDb()
        .select({
            userId: rssDrafts.userId,
            draftId: policies.draftId,
            revision: policies.revision,
        })
        .from(policies)
        .innerJoin(rssDrafts, eq(rssDrafts.id, policies.draftId))
        .where(and(eq(policies.enabled, true), lte(policies.nextRunAt, sql`statement_timestamp()`)))
        .orderBy(asc(policies.nextRunAt), asc(policies.draftId))
        .limit(50);
    for (const target of due) {
        counts.examined++;
        try {
            const result = await recordRssLifecycleCheck(
                target.userId,
                target.draftId,
                "scheduled",
            );
            counts[result.outcome]++;
        } catch {
            counts.failed++;
            // A broken due row must not permanently occupy every bounded batch. Do not
            // overwrite a disabled/revised policy or the due time of a newer successful check.
            if (isRssLifecycleWorkerEnabled())
                try {
                    await getDb()
                        .update(policies)
                        .set({ nextRunAt: sql`statement_timestamp() + interval '1 minute'` })
                        .where(
                            and(
                                eq(policies.draftId, target.draftId),
                                eq(policies.revision, target.revision),
                                eq(policies.enabled, true),
                                lte(policies.nextRunAt, sql`statement_timestamp()`),
                                sql`exists (select 1 from ${rssDrafts} where ${rssDrafts.id} = ${target.draftId} and ${rssDrafts.userId} = ${target.userId})`,
                            ),
                        );
                } catch {
                    /* Database failures remain bounded; never log raw exception data. */
                }
        }
    }
    return counts;
}
