import { and, eq, isNull, max, or, sql } from "drizzle-orm";
import {
    episodes,
    getDb,
    jellyfinDeleteExclusions,
    jellyfinDeleteQueue,
    rssDrafts,
    seasons,
    shows,
    syncState,
    watchHistory,
    watchResetCursors,
} from "@trakt-dashboard/db";
import type { RssLifecyclePreview } from "@trakt-dashboard/types";
import { rssBindingSchema } from "./rss-filter.js";
import {
    evaluateRssLifecycle,
    MAX_LIFECYCLE_EPISODES,
    type RssLifecycleFacts,
} from "./rss-lifecycle-rules.js";
import { RssError } from "./rss.js";

export async function previewRssLifecycle(
    userId: number,
    draftId: number,
): Promise<RssLifecyclePreview> {
    return getDb().transaction(
        async (tx) => {
            // Do not reuse draft DTOs: they read/decrypt feed and connection secrets.
            const [draft] = await tx
                .select({
                    binding: rssDrafts.binding,
                    bindingIsObject: sql<boolean>`jsonb_typeof(${rssDrafts.binding}) = 'object'`,
                })
                .from(rssDrafts)
                .where(and(eq(rssDrafts.userId, userId), eq(rssDrafts.id, draftId)))
                .limit(1);
            if (!draft) throw new RssError(404, "RSS草稿不存在");
            const facts: RssLifecycleFacts = {
                draftId,
                binding: draft.bindingIsObject === true ? draft.binding : null,
                show: null,
                season: null,
                episodes: [],
                resetAt: null,
                sync: null,
                exclusions: [],
                deleteQueued: false,
            };
            const binding = rssBindingSchema.safeParse(facts.binding);
            if (!binding.success) return evaluateRssLifecycle(facts, new Date());

            // getSyncStatus() inserts a missing state row; a preview must only SELECT.
            const [sync] = await tx
                .select({
                    status: syncState.status,
                    lastSyncAt: syncState.lastSyncAt,
                    failedShows: syncState.failedShows,
                    hasError: sql<boolean>`(${syncState.error} is not null and ${syncState.error} <> '')
                        or jsonb_typeof(${syncState.failedShows}) is distinct from 'array'`,
                })
                .from(syncState)
                .where(eq(syncState.userId, userId))
                .limit(1);
            facts.sync = sync ?? null;
            const seasonNumber = binding.data.season;
            const [metadata] = await tx
                .select({
                    showId: shows.id,
                    lastSyncedAt: shows.lastSyncedAt,
                    seasonId: seasons.id,
                    episodeCount: seasons.episodeCount,
                    resetAt: sql<Date | null>`(select max(${watchResetCursors.resetAt})
                from ${watchResetCursors} where ${watchResetCursors.userId} = ${userId}
                and ${watchResetCursors.showId} = ${shows.id})`.mapWith(watchResetCursors.resetAt),
                    deleteQueued: sql<boolean>`exists (select 1 from ${jellyfinDeleteQueue}
                where ${jellyfinDeleteQueue.userId} = ${userId}
                and ${jellyfinDeleteQueue.showId} = ${shows.id}
                and (${jellyfinDeleteQueue.seasonNumber} is null or ${jellyfinDeleteQueue.seasonNumber} = ${seasonNumber}))`,
                })
                .from(shows)
                .leftJoin(
                    seasons,
                    and(eq(seasons.showId, shows.id), eq(seasons.seasonNumber, seasonNumber)),
                )
                .where(eq(shows.tmdbId, binding.data.tmdbId))
                .limit(1);
            if (!metadata) return evaluateRssLifecycle(facts, new Date());
            facts.show = { id: metadata.showId, lastSyncedAt: metadata.lastSyncedAt };
            facts.season =
                metadata.seasonId === null || metadata.episodeCount === null
                    ? null
                    : { id: metadata.seasonId, episodeCount: metadata.episodeCount };
            facts.resetAt = metadata.resetAt;
            facts.deleteQueued = metadata.deleteQueued;
            if (facts.season) {
                facts.episodes = await tx
                    .select({
                        id: episodes.id,
                        seasonId: episodes.seasonId,
                        episodeNumber: episodes.episodeNumber,
                        airDate: episodes.airDate,
                        // Aggregate per episode, not per watch row; repeats cannot cover another episode.
                        watchedAt: max(watchHistory.watchedAt),
                        unknownWatchDate: sql<boolean>`coalesce(bool_or(${watchHistory.id} is not null and ${watchHistory.watchedAt} is null), false)`,
                    })
                    .from(episodes)
                    .leftJoin(
                        watchHistory,
                        and(
                            eq(watchHistory.episodeId, episodes.id),
                            eq(watchHistory.userId, userId),
                            eq(watchHistory.mediaType, "episode"),
                        ),
                    )
                    .where(
                        and(
                            eq(episodes.showId, metadata.showId),
                            eq(episodes.seasonNumber, seasonNumber),
                        ),
                    )
                    .groupBy(episodes.id)
                    .orderBy(episodes.episodeNumber)
                    .limit(MAX_LIFECYCLE_EPISODES + 1);
            }
            facts.exclusions = await tx
                .select({
                    mode: jellyfinDeleteExclusions.mode,
                    deferUntil: jellyfinDeleteExclusions.deferUntil,
                })
                .from(jellyfinDeleteExclusions)
                .where(
                    and(
                        eq(jellyfinDeleteExclusions.userId, userId),
                        eq(jellyfinDeleteExclusions.showId, metadata.showId),
                        or(
                            isNull(jellyfinDeleteExclusions.seasonNumber),
                            eq(jellyfinDeleteExclusions.seasonNumber, seasonNumber),
                        ),
                    ),
                );
            return evaluateRssLifecycle(facts, new Date());
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
    );
}
