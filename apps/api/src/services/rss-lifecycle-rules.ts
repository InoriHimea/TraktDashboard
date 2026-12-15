import type { RssLifecyclePreview, RssLifecycleReason } from "@trakt-dashboard/types";
import { rssBindingSchema } from "./rss-filter.js";

export const MAX_LIFECYCLE_EPISODES = 1000;
const AIRING_BUFFER_MS = 7 * 86_400_000;

export interface RssLifecycleFacts {
    draftId: number;
    binding: unknown;
    show: { id: number; lastSyncedAt: Date | null } | null;
    season: { id: number; episodeCount: number } | null;
    episodes: Array<{
        id: number;
        seasonId: number | null;
        episodeNumber: number;
        airDate: Date | string | null;
        watchedAt: Date | null;
        unknownWatchDate: boolean;
    }>;
    resetAt: Date | null;
    sync: {
        status: string;
        lastSyncAt: Date | null;
        failedShows: unknown;
        hasError: boolean;
    } | null;
    exclusions: Array<{ mode: string; deferUntil: Date | null }>;
    deleteQueued: boolean;
}

function time(value: Date | null): number | null {
    return value instanceof Date && Number.isFinite(value.getTime()) ? value.getTime() : null;
}
function iso(value: Date | null): string | null {
    return time(value) === null ? null : value!.toISOString();
}
function airTime(value: Date | string | null): number | null {
    if (typeof value !== "string") return time(value);
    // Air dates are text in the schema. Reject rollover dates and timezone-less timestamps.
    if (
        !/^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d))?$/.test(
            value,
        )
    )
        return null;
    const date = new Date(`${value.slice(0, 10)}T00:00:00Z`);
    if (time(date) === null || date.toISOString().slice(0, 10) !== value.slice(0, 10)) return null;
    return time(new Date(value));
}

export function evaluateRssLifecycle(facts: RssLifecycleFacts, now: Date): RssLifecyclePreview {
    const nowMs = time(now);
    if (nowMs === null) throw new Error("RSS预览评估时间无效");
    const reasons = new Set<RssLifecycleReason>();
    const evidence: RssLifecyclePreview["evidence"] = {
        expectedEpisodes: null,
        knownEpisodes: new Set(facts.episodes.map((episode) => episode.id)).size,
        airedEpisodes: 0,
        watchedEpisodes: 0,
        lastAirDate: null,
        bufferUntil: null,
        resetAt: iso(facts.resetAt),
        syncStatus: facts.sync?.status ?? null,
        lastSyncAt: iso(facts.sync?.lastSyncAt ?? null),
        metadataUpdatedAt: iso(facts.show?.lastSyncedAt ?? null),
    };
    const keepReasons = new Set<RssLifecycleReason>([
        "not-fully-aired",
        "not-fully-watched",
        "buffer-active",
    ]);
    const finish = (): RssLifecyclePreview => ({
        draftId: facts.draftId,
        evaluatedAt: now.toISOString(),
        decision: [...reasons].some((reason) => !keepReasons.has(reason))
            ? "blocked"
            : reasons.size
              ? "keep"
              : "pause-candidate",
        reasons: [...reasons],
        readOnly: true,
        executionAllowed: false,
        remoteVerified: false,
        // Sync cursors and show timestamps do not prove a current, complete remote snapshot.
        freshness: "unverified",
        evidence,
    });
    const parsed = rssBindingSchema.safeParse(facts.binding);
    if (!parsed.success) {
        reasons.add("invalid-binding");
        return finish();
    }
    if (parsed.data.episodeStart !== undefined || parsed.data.episodeEnd !== undefined)
        reasons.add("episode-range-unverified");
    if (!facts.sync) {
        reasons.add("sync-unavailable");
    } else {
        const lastSync = time(facts.sync.lastSyncAt);
        if (lastSync === null || lastSync > nowMs) reasons.add("sync-unavailable");
        if (facts.sync.status === "running") reasons.add("sync-running");
        else if (facts.sync.status !== "completed") reasons.add("sync-failed");
        if (
            facts.sync.hasError ||
            !Array.isArray(facts.sync.failedShows) ||
            facts.sync.failedShows.length
        )
            reasons.add("sync-failed");
    }
    for (const exclusion of facts.exclusions) {
        if (exclusion.mode === "never") reasons.add("protected");
        else if (exclusion.mode === "defer") {
            const until = time(exclusion.deferUntil);
            if (until === null) reasons.add("protection-unknown");
            else if (until > nowMs) reasons.add("protected");
        } else reasons.add("protection-unknown");
    }
    if (facts.deleteQueued) reasons.add("delete-queued");
    if (!facts.show) {
        reasons.add("show-missing");
        return finish();
    }
    const metadataTime = time(facts.show.lastSyncedAt);
    if (metadataTime === null || metadataTime > nowMs) reasons.add("metadata-unavailable");
    if (!facts.season) {
        reasons.add("season-missing");
        return finish();
    }
    const expected = facts.season.episodeCount;
    if (Number.isInteger(expected) && expected > 0 && expected <= MAX_LIFECYCLE_EPISODES)
        evidence.expectedEpisodes = expected;
    const ids = new Set<number>();
    const numbers = new Set<number>();
    if (evidence.expectedEpisodes === null || facts.episodes.length !== expected)
        reasons.add("episode-catalog-incomplete");
    const reset = time(facts.resetAt);
    if (facts.resetAt !== null && (reset === null || reset > nowMs))
        reasons.add("watch-dates-unknown");
    let lastAir: number | null = null;
    for (const episode of facts.episodes) {
        if (
            (episode.seasonId !== null && episode.seasonId !== facts.season.id) ||
            !Number.isSafeInteger(episode.id) ||
            episode.id <= 0 ||
            ids.has(episode.id) ||
            !Number.isInteger(episode.episodeNumber) ||
            episode.episodeNumber < 1 ||
            episode.episodeNumber > expected ||
            numbers.has(episode.episodeNumber)
        )
            reasons.add("episode-catalog-incomplete");
        ids.add(episode.id);
        numbers.add(episode.episodeNumber);
        const air = airTime(episode.airDate);
        if (air === null) reasons.add("air-dates-unknown");
        else {
            lastAir = lastAir === null ? air : Math.max(lastAir, air);
            if (air <= nowMs) evidence.airedEpisodes += 1;
        }
        const watched = time(episode.watchedAt);
        const postReset = watched !== null && (reset === null || watched > reset);
        if (
            (episode.watchedAt !== null && (watched === null || watched > nowMs)) ||
            (episode.unknownWatchDate && !postReset)
        )
            reasons.add("watch-dates-unknown");
        if (postReset && watched! <= nowMs) evidence.watchedEpisodes += 1;
    }
    if (lastAir !== null) {
        evidence.lastAirDate = iso(new Date(lastAir));
        evidence.bufferUntil = iso(new Date(lastAir + AIRING_BUFFER_MS));
        if (nowMs <= lastAir + AIRING_BUFFER_MS) reasons.add("buffer-active");
    }
    if (evidence.airedEpisodes < expected) reasons.add("not-fully-aired");
    if (evidence.watchedEpisodes < expected) reasons.add("not-fully-watched");
    return finish();
}
