import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type { Sql } from "postgres";
import { rssPauseActions } from "@trakt-dashboard/db";
import {
    rssPauseClaimSchema,
    rssPauseOutcomeSchema,
    rssPauseTokenSchema,
    type RssPauseClaimInput,
    type RssPauseClaimResult,
    type RssPauseHistory,
    type RssPauseJournal,
} from "./rss-pause-record.js";

const actions = rssPauseActions;
const fields = {
    userId: actions.userId,
    operationKey: actions.operationKey,
    connectionNamespace: actions.connectionNamespace,
    connectionGeneration: actions.connectionGeneration,
    remoteTaskId: actions.remoteTaskId,
    requestDigest: actions.requestDigest,
    status: actions.status,
    resultCode: actions.resultCode,
    resultPhase: actions.resultPhase,
    finishedAt: actions.finishedAt,
};
function sameBinding(row: RssPauseClaimInput, input: RssPauseClaimInput): boolean {
    return (
        row.userId === input.userId &&
        row.operationKey === input.operationKey &&
        row.connectionNamespace === input.connectionNamespace &&
        row.connectionGeneration === input.connectionGeneration &&
        row.remoteTaskId === input.remoteTaskId &&
        row.requestDigest === input.requestDigest
    );
}
function history(row: {
    status: string;
    resultCode: string | null;
    resultPhase: string | null;
    finishedAt: Date | null;
}): RssPauseHistory {
    if (row.status === "started") {
        if (row.resultCode !== null || row.resultPhase !== null || row.finishedAt !== null) {
            throw new Error("RSS_PAUSE_JOURNAL_INVALID_RECORD");
        }
        return { status: "started" };
    }
    if (row.finishedAt === null) throw new Error("RSS_PAUSE_JOURNAL_INVALID_RECORD");
    return rssPauseOutcomeSchema.parse({
        status: row.status,
        ...(row.resultCode === null ? {} : { code: row.resultCode }),
        ...(row.resultPhase === null ? {} : { phase: row.resultPhase }),
    });
}

/** Root pool only: a transaction/savepoint is not a durable claim boundary. */
export function createRssPauseJournal(client: Sql): RssPauseJournal {
    const db = (() => {
        try {
            if (
                typeof client !== "function" ||
                typeof client.begin !== "function" ||
                "savepoint" in client ||
                "release" in client
            ) {
                throw new Error("RSS_PAUSE_ROOT_CLIENT_REQUIRED");
            }
            return drizzle(client);
        } catch {
            throw new Error("RSS_PAUSE_ROOT_CLIENT_REQUIRED");
        }
    })();
    return {
        async claim(input): Promise<RssPauseClaimResult> {
            try {
                const fixed = rssPauseClaimSchema.parse(input);
                // The owned root DB waits for COMMIT before exposing the created claim.
                return await db.transaction(
                    async (tx): Promise<RssPauseClaimResult> => {
                        const token = randomUUID();
                        const inserted = await tx
                            .insert(actions)
                            .values({ ...fixed, claimToken: token, status: "started" })
                            .onConflictDoNothing()
                            .returning({ token: actions.claimToken });
                        if (inserted.length === 1) {
                            if (inserted[0].token !== token) {
                                throw new Error("RSS_PAUSE_JOURNAL_INVALID_TOKEN");
                            }
                            return { kind: "claimed", claimToken: token };
                        }
                        if (inserted.length !== 0)
                            throw new Error("RSS_PAUSE_JOURNAL_INVALID_INSERT");
                        // A later READ COMMITTED statement can see the concurrent winner.
                        const [existing] = await tx
                            .select(fields)
                            .from(actions)
                            .where(
                                and(
                                    eq(actions.userId, fixed.userId),
                                    eq(actions.operationKey, fixed.operationKey),
                                ),
                            )
                            .limit(1);
                        if (existing) {
                            if (!sameBinding(existing, fixed)) return { kind: "key-mismatch" };
                            return { kind: "replay", record: history(existing) };
                        }
                        const [held] = await tx
                            .select({ id: actions.id })
                            .from(actions)
                            .where(
                                and(
                                    eq(actions.userId, fixed.userId),
                                    eq(actions.connectionNamespace, fixed.connectionNamespace),
                                    eq(actions.connectionGeneration, fixed.connectionGeneration),
                                    eq(actions.remoteTaskId, fixed.remoteTaskId),
                                    inArray(actions.status, ["started", "uncertain"]),
                                ),
                            )
                            .limit(1);
                        return { kind: held ? "target-held" : "unavailable" };
                    },
                    { isolationLevel: "read committed", accessMode: "read write" },
                );
            } catch {
                throw new Error("RSS_PAUSE_JOURNAL_FAILED");
            }
        },
        async complete(input, claimToken, outcome): Promise<boolean> {
            try {
                const fixed = rssPauseClaimSchema.parse(input);
                const token = rssPauseTokenSchema.parse(claimToken);
                const result = rssPauseOutcomeSchema.parse(outcome);
                return await db.transaction(
                    async (tx) => {
                        const updated = await tx
                            .update(actions)
                            .set({
                                status: result.status,
                                resultCode: "code" in result ? result.code : null,
                                resultPhase: "phase" in result ? result.phase : null,
                                finishedAt: sql`statement_timestamp()`,
                            })
                            .where(
                                and(
                                    eq(actions.userId, fixed.userId),
                                    eq(actions.operationKey, fixed.operationKey),
                                    eq(actions.connectionNamespace, fixed.connectionNamespace),
                                    eq(actions.connectionGeneration, fixed.connectionGeneration),
                                    eq(actions.remoteTaskId, fixed.remoteTaskId),
                                    eq(actions.requestDigest, fixed.requestDigest),
                                    eq(actions.claimToken, token),
                                    eq(actions.status, "started"),
                                ),
                            )
                            .returning({ id: actions.id });
                        if (updated.length > 1) throw new Error("RSS_PAUSE_JOURNAL_INVALID_UPDATE");
                        return updated.length === 1;
                    },
                    { isolationLevel: "read committed", accessMode: "read write" },
                );
            } catch {
                throw new Error("RSS_PAUSE_JOURNAL_FAILED");
            }
        },
    };
}
