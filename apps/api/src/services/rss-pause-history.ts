import { and, desc, eq, lt } from "drizzle-orm";
import { getDb, rssPauseActions } from "@trakt-dashboard/db";
import type { RssPauseAction, RssPauseActionPage } from "@trakt-dashboard/types";
import { z } from "zod";
import { rssPauseHistorySchema } from "./rss-pause-record.js";
import { RssError } from "./rss.js";

const positiveId = z.number().int().min(1).max(2_147_483_647);
const queryNumber = z.union([
    positiveId,
    z
        .string()
        .max(10)
        .regex(/^[1-9]\d*$/)
        .transform(Number)
        .pipe(positiveId),
]);
export const rssPauseHistoryQuerySchema = z
    .object({
        beforeId: queryNumber.optional(),
        limit: queryNumber.pipe(z.number().max(50)).default(20),
    })
    .strict();

// Deliberately omit operation keys, connection scopes, digests and claim tokens in SQL.
const fields = {
    id: rssPauseActions.id,
    remoteTaskId: rssPauseActions.remoteTaskId,
    status: rssPauseActions.status,
    resultCode: rssPauseActions.resultCode,
    resultPhase: rssPauseActions.resultPhase,
    createdAt: rssPauseActions.createdAt,
    finishedAt: rssPauseActions.finishedAt,
};
const rowSchema = z
    .object({
        id: positiveId,
        remoteTaskId: positiveId,
        status: z.string(),
        resultCode: z.string().nullable(),
        resultPhase: z.string().nullable(),
        createdAt: z.date(),
        finishedAt: z.date().nullable(),
    })
    .strict();

function actionDto(input: unknown): RssPauseAction {
    try {
        const row = rowSchema.parse(input);
        const hasCode = row.status === "uncertain" || row.status === "not_attempted";
        if (
            (!hasCode && row.resultCode !== null) ||
            (row.status !== "uncertain" && row.resultPhase !== null) ||
            (row.status === "started") !== (row.finishedAt === null)
        )
            throw new Error("invalid persisted outcome");
        const outcome = rssPauseHistorySchema.parse({
            status: row.status,
            ...(hasCode ? { code: row.resultCode } : {}),
            ...(row.status === "uncertain" ? { phase: row.resultPhase } : {}),
        });
        return {
            id: row.id,
            remoteTaskId: row.remoteTaskId,
            outcome,
            createdAt: row.createdAt.toISOString(),
            finishedAt: row.finishedAt?.toISOString() ?? null,
        };
    } catch {
        throw new RssError(502, "本地暂停历史记录无效；未查询或更改NAS");
    }
}

export async function listRssPauseActions(
    userId: number,
    input: unknown = {},
): Promise<RssPauseActionPage> {
    positiveId.parse(userId);
    const query = rssPauseHistoryQuerySchema.parse(input);
    const rows = await getDb()
        .select(fields)
        .from(rssPauseActions)
        .where(
            and(
                eq(rssPauseActions.userId, userId),
                query.beforeId === undefined ? undefined : lt(rssPauseActions.id, query.beforeId),
            ),
        )
        .orderBy(desc(rssPauseActions.id))
        .limit(query.limit + 1);
    if (rows.length > query.limit + 1) throw new RssError(502, "本地暂停历史分页无效");
    const actions = rows.map(actionDto);
    let previousId = query.beforeId ?? 2_147_483_648;
    for (const action of actions) {
        if (action.id >= previousId) throw new RssError(502, "本地暂停历史分页无效");
        previousId = action.id;
    }
    const page = actions.slice(0, query.limit);
    return {
        actions: page,
        nextCursor: actions.length > query.limit ? page[page.length - 1].id : null,
        historical: true,
        remoteVerified: false,
        executionAllowed: false,
    };
}
