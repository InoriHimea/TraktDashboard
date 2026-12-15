import {
    type getDb,
    episodes,
    jellyfinDeleteExclusions,
    jellyfinDeleteQueue,
    movies,
    shows,
    userSettings,
    watchHistory,
} from "@trakt-dashboard/db";
import { and, eq, sql } from "drizzle-orm";
import { decryptToken } from "../lib/encrypt.js";
import { resolveApiSecret } from "../lib/secret.js";
import { normalizeJellyfinDeleteUserId } from "../lib/jellyfin-delete-user-id.js";
import { assertJellyfinDeletionPlayed } from "../services/jellyfin-delete-user.js";
import type { JellyfinConfig } from "../services/jellyfin.js";
import {
    fetchJellyfinDeletionEpisodes,
    fetchJellyfinDeletionMovie,
    verifyJellyfinDeletionLeaf,
    type DeletionLeaf,
} from "../services/jellyfin-delete-snapshot.js";
import {
    getTmdbMovieForDeletion,
    getTmdbSeasonForDeletion,
    getTmdbShowForDeletion,
} from "../services/tmdb.js";
import { DeleteSafetyError, planShowLeafDeletion } from "./jellyfin-delete-evidence.js";
import { isMovieEligible } from "./jellyfin-auto-delete-rules.js";

export interface DeletionTarget {
    showId: number | null;
    movieId: number | null;
    tmdbId: number;
    seasonNumber: number | null;
}

export interface DeletionPlan {
    leaves: readonly DeletionLeaf[];
    assertCurrent: (leaf: DeletionLeaf) => Promise<void>;
}

// This is an evidence expiry, not a change to the seven/thirty-day retention rules.
export const DELETE_PROOF_MAX_AGE_MS = 60_000;
const executions = new WeakMap<DeletionPlan, { used: boolean; remaining: Set<string> }>();
const positiveId = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const safeItemId = (value: unknown): value is string =>
    typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);

function fail(reason: string): never {
    throw new DeleteSafetyError(reason);
}

function record(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) fail("invalid-metadata");
    return value as Record<string, unknown>;
}

function libraries(value: unknown): string[] {
    if (!Array.isArray(value) || value.length === 0 || !value.every(safeItemId)) {
        fail("invalid-library-scope");
    }
    if (new Set(value).size !== value.length) fail("ambiguous-library-scope");
    return [...value].sort();
}

function leafSetKey(leaves: readonly DeletionLeaf[]): string {
    return JSON.stringify(
        leaves
            .map((leaf) => [
                leaf.id,
                leaf.tmdbId,
                leaf.type,
                leaf.seriesId,
                leaf.seasonNumber,
                leaf.episodeNumber,
                leaf.fingerprint,
            ])
            .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
}

function assertProofAge(startedAt: number): void {
    const age = Date.now() - startedAt;
    if (!Number.isFinite(age) || age < 0 || age >= DELETE_PROOF_MAX_AGE_MS) {
        fail("expired-deletion-proof");
    }
}

export async function prepareDeletion(
    db: ReturnType<typeof getDb>,
    configuration: JellyfinConfig,
    userId: number,
    libraryIds: string[],
    requestedTarget: DeletionTarget,
    requestedOptions: { queueId?: number; requireEnabled: boolean },
): Promise<DeletionPlan> {
    const cfg = Object.freeze({ ...configuration });
    const target = Object.freeze({ ...requestedTarget });
    const options = Object.freeze({ ...requestedOptions });
    if (
        !positiveId(userId) ||
        !positiveId(target.tmdbId) ||
        typeof cfg.url !== "string" ||
        !cfg.url ||
        typeof cfg.apiKey !== "string" ||
        !cfg.apiKey
    ) {
        fail("invalid-target");
    }
    const isShow = positiveId(target.showId) && target.movieId === null;
    const isMovie = positiveId(target.movieId) && target.showId === null;
    if (!isShow && !isMovie) fail("invalid-target");
    if (
        (target.seasonNumber !== null &&
            (!Number.isSafeInteger(target.seasonNumber) || target.seasonNumber < 0)) ||
        (isMovie && target.seasonNumber !== null) ||
        (options.queueId !== undefined && !positiveId(options.queueId)) ||
        typeof options.requireEnabled !== "boolean"
    ) {
        fail("invalid-target");
    }
    const scope = libraries(libraryIds);
    const startedAt = Date.now();

    const readLocalState = async () => {
        try {
            const settings = await db
                .select({
                    enabled: userSettings.jellyfinAutoDeleteEnabled,
                    url: userSettings.jellyfinUrl,
                    key: userSettings.jellyfinApiKey,
                    libraries: userSettings.jellyfinAutoDeleteLibraryIds,
                    boundUserId: userSettings.jellyfinAutoDeleteUserId,
                })
                .from(userSettings)
                .where(eq(userSettings.userId, userId));
            if (settings.length !== 1) fail("settings-unavailable");
            const settingsRow = settings[0]!;
            const boundUserId = normalizeJellyfinDeleteUserId(settingsRow.boundUserId);
            if (!boundUserId) fail("deletion-user-not-bound");
            if (
                typeof settingsRow.enabled !== "boolean" ||
                (options.requireEnabled && !settingsRow.enabled) ||
                settingsRow.url !== cfg.url ||
                !settingsRow.key ||
                !settingsRow.libraries ||
                decryptToken(settingsRow.key, resolveApiSecret()) !== cfg.apiKey ||
                JSON.stringify(libraries(JSON.parse(settingsRow.libraries))) !==
                    JSON.stringify(scope)
            ) {
                fail("settings-changed-or-disabled");
            }
            if (options.queueId !== undefined) {
                const queue = await db
                    .select({
                        showId: jellyfinDeleteQueue.showId,
                        movieId: jellyfinDeleteQueue.movieId,
                        seasonNumber: jellyfinDeleteQueue.seasonNumber,
                    })
                    .from(jellyfinDeleteQueue)
                    .where(
                        and(
                            eq(jellyfinDeleteQueue.userId, userId),
                            eq(jellyfinDeleteQueue.id, options.queueId),
                        ),
                    );
                if (
                    queue.length !== 1 ||
                    queue[0]!.showId !== target.showId ||
                    queue[0]!.movieId !== target.movieId ||
                    queue[0]!.seasonNumber !== target.seasonNumber
                ) {
                    fail("queue-changed-or-cancelled");
                }
            }
            const exclusions = await db
                .select({
                    seasonNumber: jellyfinDeleteExclusions.seasonNumber,
                    mode: jellyfinDeleteExclusions.mode,
                    deferUntil: jellyfinDeleteExclusions.deferUntil,
                })
                .from(jellyfinDeleteExclusions)
                .where(
                    and(
                        eq(jellyfinDeleteExclusions.userId, userId),
                        isShow
                            ? eq(jellyfinDeleteExclusions.showId, target.showId!)
                            : eq(jellyfinDeleteExclusions.movieId, target.movieId!),
                    ),
                );
            for (const exclusion of exclusions) {
                if (
                    exclusion.seasonNumber !== null &&
                    (!Number.isSafeInteger(exclusion.seasonNumber) || exclusion.seasonNumber < 0)
                ) {
                    fail("invalid-exclusion");
                }
                if (exclusion.mode !== "never" && exclusion.mode !== "defer") {
                    fail("invalid-exclusion");
                }
                let active = exclusion.mode === "never";
                if (exclusion.mode === "defer") {
                    if (
                        !(exclusion.deferUntil instanceof Date) ||
                        !Number.isFinite(exclusion.deferUntil.getTime())
                    ) {
                        fail("invalid-exclusion");
                    }
                    active = exclusion.deferUntil.getTime() > Date.now();
                }
                if (
                    active &&
                    (isMovie ||
                        target.seasonNumber === null ||
                        exclusion.seasonNumber === null ||
                        exclusion.seasonNumber === target.seasonNumber)
                ) {
                    fail("excluded");
                }
            }
            if (isShow) {
                const showRows = await db
                    .select({ tmdbId: shows.tmdbId })
                    .from(shows)
                    .where(eq(shows.id, target.showId!));
                if (showRows.length !== 1 || showRows[0]!.tmdbId !== target.tmdbId) {
                    fail("local-identity-changed");
                }
                const localEpisodes = await db
                    .select({
                        tmdbId: episodes.tmdbId,
                        seasonNumber: episodes.seasonNumber,
                        episodeNumber: episodes.episodeNumber,
                        watched: sql<boolean>`exists (select 1 from ${watchHistory} where ${watchHistory.episodeId} = ${episodes.id} and ${watchHistory.userId} = ${userId} and ${watchHistory.mediaType} = 'episode')`,
                    })
                    .from(episodes)
                    .where(
                        and(
                            eq(episodes.showId, target.showId!),
                            target.seasonNumber === null
                                ? undefined
                                : eq(episodes.seasonNumber, target.seasonNumber),
                        ),
                    );
                for (const episode of localEpisodes) {
                    if (
                        !positiveId(episode.tmdbId) ||
                        !Number.isSafeInteger(episode.seasonNumber) ||
                        episode.seasonNumber < 0 ||
                        !positiveId(episode.episodeNumber) ||
                        typeof episode.watched !== "boolean"
                    ) {
                        fail("incomplete-local-episode-identity");
                    }
                }
                localEpisodes.sort(
                    (a, b) =>
                        a.seasonNumber - b.seasonNumber ||
                        a.episodeNumber - b.episodeNumber ||
                        a.tmdbId! - b.tmdbId!,
                );
                return {
                    enabled: settingsRow.enabled,
                    boundUserId,
                    localEpisodes,
                    lastWatchedAt: null,
                };
            }
            const movieRows = await db
                .select({ tmdbId: movies.tmdbId })
                .from(movies)
                .where(eq(movies.id, target.movieId!));
            if (movieRows.length !== 1 || movieRows[0]!.tmdbId !== target.tmdbId) {
                fail("local-identity-changed");
            }
            const watches = await db
                .select({
                    latest: sql<Date | null>`max(${watchHistory.watchedAt})`.mapWith(
                        watchHistory.watchedAt,
                    ),
                })
                .from(watchHistory)
                .where(
                    and(
                        eq(watchHistory.userId, userId),
                        eq(watchHistory.movieId, target.movieId!),
                        eq(watchHistory.mediaType, "movie"),
                    ),
                );
            if (watches.length !== 1) fail("watch-state-unavailable");
            const latest = watches[0]!.latest;
            if (!(latest instanceof Date) || !Number.isFinite(latest.getTime())) {
                fail("watch-state-unavailable");
            }
            return {
                enabled: settingsRow.enabled,
                boundUserId,
                localEpisodes: [],
                lastWatchedAt: latest.toISOString(),
            };
        } catch (error) {
            if (error instanceof DeleteSafetyError) throw error;
            fail("local-state-unavailable");
        }
    };

    const before = await readLocalState();
    let leaves: DeletionLeaf[];
    try {
        if (isShow) {
            const show = record(await getTmdbShowForDeletion(target.tmdbId, userId));
            if (show.id !== target.tmdbId || !Array.isArray(show.seasons)) {
                fail("invalid-show-metadata");
            }
            if (show.seasons.length > 100) fail("metadata-scope-too-large");
            const seasonNumbers: number[] = [];
            for (const value of show.seasons) {
                const season = record(value);
                if (
                    !Number.isSafeInteger(season.season_number) ||
                    (season.season_number as number) < 0 ||
                    !Number.isSafeInteger(season.episode_count) ||
                    (season.episode_count as number) < 0
                ) {
                    fail("invalid-season-metadata");
                }
                if (
                    target.seasonNumber === season.season_number ||
                    (target.seasonNumber === null && season.episode_count !== 0)
                ) {
                    seasonNumbers.push(season.season_number as number);
                }
            }
            if (
                seasonNumbers.length === 0 ||
                new Set(seasonNumbers).size !== seasonNumbers.length
            ) {
                fail("missing-or-ambiguous-season");
            }
            const seasons: unknown[] = [];
            for (const season of seasonNumbers) {
                assertProofAge(startedAt);
                seasons.push(await getTmdbSeasonForDeletion(target.tmdbId, season, userId));
            }
            const inventory = await fetchJellyfinDeletionEpisodes(
                cfg,
                scope,
                target.tmdbId,
                target.seasonNumber,
            );
            const current = await readLocalState();
            if (JSON.stringify(current) !== JSON.stringify(before)) fail("local-state-changed");
            leaves = planShowLeafDeletion({
                tmdbId: target.tmdbId,
                seasonNumber: target.seasonNumber,
                show,
                seasons,
                localEpisodes: current.localEpisodes,
                inventory,
                nowMs: Date.now(),
            });
        } else {
            const movie = record(await getTmdbMovieForDeletion(target.tmdbId, userId));
            if (movie.id !== target.tmdbId) fail("invalid-movie-metadata");
            if (!isMovieEligible(before.lastWatchedAt, Date.now())) fail("movie-retention");
            leaves = [await fetchJellyfinDeletionMovie(cfg, scope, target.tmdbId)];
            const current = await readLocalState();
            if (JSON.stringify(current) !== JSON.stringify(before)) fail("local-state-changed");
        }
    } catch (error) {
        if (error instanceof DeleteSafetyError) throw error;
        fail("fresh-evidence-unavailable");
    }
    assertProofAge(startedAt);
    if (
        leaves.length === 0 ||
        leaves.some(
            (leaf) =>
                !safeItemId(leaf.id) ||
                leaf.type !== (isShow ? "Episode" : "Movie") ||
                !leaf.fingerprint ||
                (isMovie &&
                    (leaf.tmdbId !== target.tmdbId ||
                        leaf.seriesId !== null ||
                        leaf.seasonNumber !== null ||
                        leaf.episodeNumber !== null)),
        ) ||
        new Set(leaves.map((leaf) => leaf.id)).size !== leaves.length
    ) {
        fail("invalid-leaf-plan");
    }
    const fixedLeaves = Object.freeze(leaves.map((leaf) => Object.freeze({ ...leaf })));
    const snapshot = JSON.stringify(before);
    try {
        await assertJellyfinDeletionPlayed(cfg, before.boundUserId, fixedLeaves, () =>
            assertProofAge(startedAt),
        );
        if (JSON.stringify(await readLocalState()) !== snapshot) fail("local-state-changed");
        assertProofAge(startedAt);
    } catch (error) {
        if (error instanceof DeleteSafetyError) throw error;
        fail("jellyfin-played-evidence-unavailable");
    }
    const state = { used: false, remaining: new Set(fixedLeaves.map((leaf) => leaf.id)) };
    const plan: DeletionPlan = Object.freeze({
        leaves: fixedLeaves,
        assertCurrent: async (leaf: DeletionLeaf) => {
            if (!fixedLeaves.includes(leaf) || !state.remaining.has(leaf.id))
                fail("leaf-outside-plan");
            assertProofAge(startedAt);
            if (JSON.stringify(await readLocalState()) !== snapshot) fail("local-state-changed");
            try {
                let observed: DeletionLeaf[];
                if (isShow) {
                    const inventory = await fetchJellyfinDeletionEpisodes(
                        cfg,
                        scope,
                        target.tmdbId,
                        target.seasonNumber,
                    );
                    if (inventory.seriesId !== leaf.seriesId) fail("inventory-identity-changed");
                    observed = inventory.episodes;
                } else {
                    observed = [await fetchJellyfinDeletionMovie(cfg, scope, target.tmdbId)];
                }
                const remaining = fixedLeaves.filter((item) => state.remaining.has(item.id));
                if (leafSetKey(observed) !== leafSetKey(remaining)) fail("inventory-changed");
                await assertJellyfinDeletionPlayed(cfg, before.boundUserId, remaining, () =>
                    assertProofAge(startedAt),
                );
                await verifyJellyfinDeletionLeaf(cfg, leaf);
                await assertJellyfinDeletionPlayed(cfg, before.boundUserId, [leaf], () =>
                    assertProofAge(startedAt),
                );
            } catch {
                fail("inventory-or-leaf-changed-or-unreadable");
            }
            assertProofAge(startedAt);
            if (JSON.stringify(await readLocalState()) !== snapshot) fail("local-state-changed");
            assertProofAge(startedAt);
        },
    });
    executions.set(plan, state);
    return plan;
}

export async function executeDeletionPlan(
    plan: DeletionPlan,
    deleteLeaf: (itemId: string) => Promise<void>,
): Promise<number> {
    const state = executions.get(plan);
    if (!state || state.used || typeof deleteLeaf !== "function") fail("invalid-or-used-plan");
    state.used = true;
    let deleted = 0;
    for (const leaf of plan.leaves) {
        await plan.assertCurrent(leaf);
        await deleteLeaf(leaf.id);
        state.remaining.delete(leaf.id);
        deleted++;
    }
    return deleted;
}
