import { getDb, watchHistory, type Db } from "@trakt-dashboard/db";
import { and, eq, gte, isNull, lt, lte, sql } from "drizzle-orm";

const HISTORY_WINDOW_MS = 2 * 60 * 1000;
type HistoryTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

type IncrementalHistoryInput = {
    userId: number;
    watchedAt: Date;
    traktPlayId: string;
} & (
    | { mediaType: "episode"; episodeId: number; movieId?: never }
    | { mediaType: "movie"; movieId: number; episodeId?: never }
);

export class HistoryIdentityConflictError extends Error {
    constructor(message: string) {
        super(`Unresolved history identity: ${message}`);
        this.name = "HistoryIdentityConflictError";
    }
}

function validateHistory(userId: number, mediaId: number, watchedAt: Date): void {
    if (
        !Number.isInteger(userId) ||
        userId <= 0 ||
        userId > 2_147_483_647 ||
        !Number.isInteger(mediaId) ||
        mediaId <= 0 ||
        mediaId > 2_147_483_647 ||
        !Number.isFinite(watchedAt.getTime())
    ) {
        throw new HistoryIdentityConflictError("invalid user, media or watched_at");
    }
}

async function lockHistory(tx: HistoryTransaction, userId: number, mediaKey: number) {
    await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
    // Episodes use positive keys, movies negative keys. Progress and incremental
    // writers take the same transaction-scoped lock before checking history.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${userId}, ${mediaKey})`);
}

export async function upsertIncrementalTraktHistory(input: IncrementalHistoryInput): Promise<void> {
    const { userId, watchedAt, traktPlayId, mediaType } = input;
    const mediaId = mediaType === "episode" ? input.episodeId : input.movieId;
    validateHistory(userId, mediaId, watchedAt);
    if (!/^[1-9]\d*$/.test(traktPlayId)) {
        throw new HistoryIdentityConflictError("invalid Trakt play ID");
    }
    const episodeId = mediaType === "episode" ? mediaId : null;
    const movieId = mediaType === "movie" ? mediaId : null;
    const mediaColumn = mediaType === "episode" ? watchHistory.episodeId : watchHistory.movieId;

    await getDb().transaction(async (tx) => {
        await lockHistory(tx, userId, mediaType === "episode" ? mediaId : -mediaId);
        const [identified] = await tx
            .select({
                id: watchHistory.id,
                userId: watchHistory.userId,
                mediaType: watchHistory.mediaType,
                episodeId: watchHistory.episodeId,
                movieId: watchHistory.movieId,
            })
            .from(watchHistory)
            .where(eq(watchHistory.traktPlayId, traktPlayId))
            .for("update");

        if (identified) {
            if (
                identified.userId !== userId ||
                identified.mediaType !== mediaType ||
                identified.episodeId !== episodeId ||
                identified.movieId !== movieId
            ) {
                throw new HistoryIdentityConflictError(
                    `play ${traktPlayId} belongs to another user or media`,
                );
            }
            await tx
                .update(watchHistory)
                .set({ watchedAt })
                .where(eq(watchHistory.id, identified.id));
            return;
        }

        const unbound = await tx
            .select({ id: watchHistory.id })
            .from(watchHistory)
            .where(
                and(
                    eq(watchHistory.userId, userId),
                    eq(watchHistory.mediaType, mediaType),
                    eq(mediaColumn, mediaId),
                    isNull(watchHistory.traktPlayId),
                    gte(watchHistory.watchedAt, new Date(watchedAt.getTime() - HISTORY_WINDOW_MS)),
                    lte(watchHistory.watchedAt, new Date(watchedAt.getTime() + HISTORY_WINDOW_MS)),
                ),
            )
            .for("update");
        if (unbound.length) {
            // Proximity is ambiguity, not evidence of a duplicate or a license to
            // bind/delete a local viewing. Keep both identities pending review.
            throw new HistoryIdentityConflictError(
                `play ${traktPlayId} is near unbound rows ${unbound.map((r) => r.id).join(",")}`,
            );
        }

        const [inserted] = await tx
            .insert(watchHistory)
            .values({
                userId,
                mediaType,
                episodeId,
                movieId,
                watchedAt,
                source: "trakt",
                traktPlayId,
            })
            .onConflictDoNothing({ target: watchHistory.traktPlayId })
            .returning({ id: watchHistory.id });
        if (!inserted) {
            // A different media lock may have claimed this globally unique ID.
            throw new HistoryIdentityConflictError(`play ${traktPlayId} was claimed concurrently`);
        }
    });
}

export async function recordTraktEpisodeProgress(
    userId: number,
    episodeId: number,
    watchedAt: Date,
): Promise<void> {
    validateHistory(userId, episodeId, watchedAt);
    await getDb().transaction(async (tx) => {
        await lockHistory(tx, userId, episodeId);
        const nearby = await tx
            .select({
                // Match the live hotfix's millisecond-precision Date comparison.
                isExactTime: sql<boolean>`(${gte(watchHistory.watchedAt, watchedAt)} AND ${lt(watchHistory.watchedAt, new Date(watchedAt.getTime() + 1))})`,
                playId: watchHistory.traktPlayId,
            })
            .from(watchHistory)
            .where(
                and(
                    eq(watchHistory.userId, userId),
                    eq(watchHistory.mediaType, "episode"),
                    eq(watchHistory.episodeId, episodeId),
                    gte(watchHistory.watchedAt, new Date(watchedAt.getTime() - HISTORY_WINDOW_MS)),
                    lte(watchHistory.watchedAt, new Date(watchedAt.getTime() + HISTORY_WINDOW_MS)),
                ),
            )
            .for("update");
        // Same-millisecond timestamps and nearby identified plays cover the progress
        // summary. A merely nearby manual/unbound viewing does not.
        if (nearby.some((row) => row.isExactTime || row.playId)) return;
        await tx.insert(watchHistory).values({
            userId,
            mediaType: "episode",
            episodeId,
            watchedAt,
            source: "trakt",
            traktPlayId: null,
        });
    });
}
