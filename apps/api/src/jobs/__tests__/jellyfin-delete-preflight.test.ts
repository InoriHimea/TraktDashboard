import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import {
    episodes,
    jellyfinDeleteExclusions,
    jellyfinDeleteQueue,
    movies,
    shows,
    userSettings,
    watchHistory,
} from "@trakt-dashboard/db";
import type { DeletionLeaf } from "../../services/jellyfin-delete-snapshot.js";

const remote = vi.hoisted(() => ({
    show: vi.fn(),
    season: vi.fn(),
    movie: vi.fn(),
    inventory: vi.fn(),
    movieLeaf: vi.fn(),
    verify: vi.fn(),
    played: vi.fn(),
    cachedShow: vi.fn(),
    cachedSeason: vi.fn(),
}));
vi.mock("@trakt-dashboard/db", async () => ({
    ...(await vi.importActual("@trakt-dashboard/db")),
    getDb: () => {
        throw new Error("real DB access forbidden");
    },
}));
vi.mock("../../lib/encrypt.js", () => ({
    decryptToken: (value: string) => (value === "cipher" ? "key" : "changed-key"),
}));
vi.mock("../../lib/secret.js", () => ({ resolveApiSecret: () => "synthetic-secret" }));
vi.mock("../../services/tmdb.js", () => ({
    getTmdbShowForDeletion: remote.show,
    getTmdbSeasonForDeletion: remote.season,
    getTmdbMovieForDeletion: remote.movie,
    getTmdbShow: remote.cachedShow,
    getTmdbSeason: remote.cachedSeason,
}));
vi.mock("../../services/jellyfin-delete-user.js", () => ({
    assertJellyfinDeletionPlayed: remote.played,
}));
vi.mock("../../services/jellyfin-delete-snapshot.js", () => ({
    fetchJellyfinDeletionEpisodes: remote.inventory,
    fetchJellyfinDeletionMovie: remote.movieLeaf,
    verifyJellyfinDeletionLeaf: remote.verify,
}));

import {
    DELETE_PROOF_MAX_AGE_MS,
    executeDeletionPlan,
    prepareDeletion,
    type DeletionPlan,
    type DeletionTarget,
} from "../jellyfin-delete-preflight.js";
import { DeleteSafetyError } from "../jellyfin-delete-evidence.js";

let fixtureFailures: string[] = [];
const NOW = new Date("2026-10-25T12:00:00.000Z");
const cfg = { url: "http://synthetic-jellyfin.invalid", apiKey: "key" };
const target: DeletionTarget = { showId: 5, movieId: null, tmdbId: 100, seasonNumber: 1 };
const movieTarget: DeletionTarget = { showId: null, movieId: 7, tmdbId: 900, seasonNumber: null };
const leaf = (number = 1): DeletionLeaf => ({
    id: `episode-${number}`,
    tmdbId: 100 + number,
    type: "Episode",
    seriesId: "series-1",
    seasonNumber: 1,
    episodeNumber: number,
    fingerprint: "1".repeat(64),
});

function fixture(count = 1) {
    const local = Array.from({ length: count }, (_, i) => ({
        tmdbId: 101 + i,
        seasonNumber: 1,
        episodeNumber: i + 1,
        watched: true,
    }));
    const state = {
        settings: {
            enabled: true,
            url: cfg.url,
            key: "cipher",
            libraries: '["lib1"]',
            boundUserId: "11111111222233334444555555555555" as string | null,
        },
        queue: [
            {
                showId: 5 as number | null,
                movieId: null as number | null,
                seasonNumber: 1 as number | null,
            },
        ],
        exclusions: [] as Array<{
            seasonNumber: number | null;
            mode: string;
            deferUntil: Date | null;
        }>,
        local,
        leaves: local.map((_, i) => leaf(i + 1)),
        latest: new Date("2026-08-01T00:00:00.000Z") as Date | null,
        showTmdbId: 100,
        movieTmdbId: 900,
        failTable: null as unknown,
        onSettingsRead: undefined as (() => void) | undefined,
        queries: [] as Array<{ table: unknown; sql: string; params: unknown[] }>,
    };
    const dialect = new PgDialect();
    const db = {
        select(selection: Record<string, unknown>) {
            let table: unknown;
            let predicate: unknown;
            return {
                from(value: unknown) {
                    table = value;
                    return this;
                },
                where(value: unknown) {
                    predicate = value;
                    return this;
                },
                then(resolve: (rows: unknown[]) => unknown, reject: (error: unknown) => unknown) {
                    return Promise.resolve()
                        .then(() => {
                            if (table === state.failTable)
                                throw new Error("synthetic read failure");
                            const query = dialect.sqlToQuery(
                                predicate as Parameters<PgDialect["sqlToQuery"]>[0],
                            );
                            state.queries.push({ table, sql: query.sql, params: query.params });
                            if (
                                [
                                    userSettings,
                                    jellyfinDeleteQueue,
                                    jellyfinDeleteExclusions,
                                    watchHistory,
                                ].includes(table as any)
                            ) {
                                expect(query.sql).toContain('"user_id"');
                                expect(query.params).toContain(1);
                            }
                            if (table === userSettings) {
                                state.onSettingsRead?.();
                                return [structuredClone(state.settings)];
                            }
                            if (table === jellyfinDeleteQueue) {
                                expect(query.params).toContain(10);
                                return structuredClone(state.queue);
                            }
                            if (table === jellyfinDeleteExclusions) {
                                expect(query.params).toContain(
                                    state.queue[0]?.movieId === 7 ? 7 : 5,
                                );
                                return structuredClone(state.exclusions);
                            }
                            if (table === shows) {
                                expect(query.params).toContain(5);
                                return [{ tmdbId: state.showTmdbId }];
                            }
                            if (table === episodes) {
                                expect(query.params).toContain(5);
                                const watched = dialect.sqlToQuery(
                                    selection.watched as Parameters<PgDialect["sqlToQuery"]>[0],
                                );
                                expect(watched.sql).toContain('"watch_history"."user_id"');
                                expect(watched.params).toContain(1);
                                return structuredClone(state.local);
                            }
                            if (table === movies) {
                                expect(query.params).toContain(7);
                                return [{ tmdbId: state.movieTmdbId }];
                            }
                            if (table === watchHistory) {
                                expect(query.params).toContain(7);
                                expect(query.params).toContain("movie");
                                return [{ latest: state.latest }];
                            }
                            throw new Error("unexpected DB query; no default empty result");
                        })
                        .catch((error: unknown) => {
                            if (
                                !(error instanceof Error) ||
                                error.message !== "synthetic read failure"
                            ) {
                                fixtureFailures.push(String(error));
                            }
                            throw error;
                        })
                        .then(resolve, reject);
                },
            };
        },
    };
    remote.show.mockResolvedValue({
        id: 100,
        status: "Ended",
        number_of_seasons: 1,
        number_of_episodes: count,
        seasons: [{ id: 1001, season_number: 1, episode_count: count }],
    });
    remote.season.mockResolvedValue({
        id: 1001,
        season_number: 1,
        episodes: local.map((e) => ({
            id: e.tmdbId,
            season_number: e.seasonNumber,
            episode_number: e.episodeNumber,
            air_date: "2026-09-01",
        })),
    });
    remote.inventory.mockImplementation(async () => ({
        seriesId: "series-1",
        episodes: structuredClone(state.leaves),
    }));
    remote.movie.mockResolvedValue({ id: 900, release_date: "2025-01-01" });
    remote.movieLeaf.mockResolvedValue({
        id: "movie-1",
        tmdbId: 900,
        type: "Movie",
        seriesId: null,
        seasonNumber: null,
        episodeNumber: null,
        fingerprint: "2".repeat(64),
    });
    remote.verify.mockResolvedValue(undefined);
    remote.played.mockImplementation(async (_cfg, _id, _leaves, fresh: () => void) => fresh());
    return { state, db: db as unknown as Parameters<typeof prepareDeletion>[0] };
}

beforeEach(() => {
    fixtureFailures = [];
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.stubGlobal(
        "fetch",
        vi.fn(() => {
            throw new Error("unmocked network forbidden");
        }),
    );
});
afterEach(() => {
    try {
        expect(fixtureFailures).toEqual([]);
    } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    }
});

async function prepare(f: ReturnType<typeof fixture>, value = target, requireEnabled = true) {
    return prepareDeletion(f.db, cfg, 1, ["lib1"], value, { queueId: 10, requireEnabled });
}

describe("strict deletion preflight", () => {
    it.each([null, "", "admin", "0".repeat(32)])(
        "refuses missing or malformed binding at case %#",
        async (boundUserId) => {
            const f = fixture();
            f.state.settings.boundUserId = boundUserId;
            await expect(prepare(f)).rejects.toThrow("deletion-user-not-bound");
            expect(remote.show).not.toHaveBeenCalled();
            expect(remote.played).not.toHaveBeenCalled();
        },
    );

    it("binds all initial and remaining leaves to the same explicit account", async () => {
        const f = fixture(2);
        const plan = await prepare(f);
        const remove = vi.fn(async (id: string) => {
            f.state.leaves = f.state.leaves.filter((item) => item.id !== id);
        });
        await expect(executeDeletionPlan(plan, remove)).resolves.toBe(2);
        expect(
            remote.played.mock.calls.map((call) => call[2].map((item: DeletionLeaf) => item.id)),
        ).toEqual([
            ["episode-1", "episode-2"],
            ["episode-1", "episode-2"],
            ["episode-1"],
            ["episode-2"],
            ["episode-2"],
        ]);
        expect(
            remote.played.mock.calls.every((call) => call[1] === f.state.settings.boundUserId),
        ).toBe(true);
    });

    it("blocks both admission and manual execution when Jellyfin played evidence fails", async () => {
        const f = fixture();
        f.state.settings.enabled = false;
        remote.played.mockRejectedValue(new Error("not played"));
        await expect(prepare(f, target, false)).rejects.toThrow(
            "jellyfin-played-evidence-unavailable",
        );
    });

    it("rejects a changed binding after preparation", async () => {
        const f = fixture();
        const plan = await prepare(f);
        f.state.settings.boundUserId = "aaaaaaaa222233334444555555555555";
        const remove = vi.fn();
        await expect(executeDeletionPlan(plan, remove)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(remove).not.toHaveBeenCalled();
        expect(remote.played).toHaveBeenCalledTimes(1);
    });

    it("rechecks binding changes during played evidence collection", async () => {
        const f = fixture();
        remote.played.mockImplementation(async () => {
            f.state.settings.boundUserId = null;
        });
        await expect(prepare(f)).rejects.toThrow("deletion-user-not-bound");
    });

    it("blocks an execution when played evidence was revoked after successful preparation", async () => {
        const f = fixture();
        const plan = await prepare(f);
        remote.played.mockRejectedValue(new Error("revoked"));
        const remove = vi.fn();
        await expect(executeDeletionPlan(plan, remove)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(remove).not.toHaveBeenCalled();
    });

    it("deletes only fixed episode leaves, never the series or season container", async () => {
        const f = fixture(2);
        const plan = await prepare(f);
        const remove = vi.fn(async (id: string) => {
            f.state.leaves = f.state.leaves.filter((item) => item.id !== id);
        });
        await expect(executeDeletionPlan(plan, remove)).resolves.toBe(2);
        expect(remove.mock.calls).toEqual([["episode-1"], ["episode-2"]]);
        expect(remote.verify).toHaveBeenCalledTimes(2);
        expect(remote.cachedShow).not.toHaveBeenCalled();
        expect(remote.cachedSeason).not.toHaveBeenCalled();
    });

    it("rejects a grown inventory without widening prepared targets", async () => {
        const f = fixture();
        const plan = await prepare(f);
        f.state.leaves.push(leaf(2));
        const remove = vi.fn();
        await expect(executeDeletionPlan(plan, remove)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(remove).not.toHaveBeenCalled();
        expect(Object.isFrozen(plan.leaves)).toBe(true);
        expect(plan.leaves.map((item) => item.id)).toEqual(["episode-1"]);
    });

    it("stops when a new item arrives between two leaf deletions", async () => {
        const f = fixture(2);
        const plan = await prepare(f);
        const remove = vi.fn(async (id: string) => {
            f.state.leaves = f.state.leaves.filter((item) => item.id !== id);
            f.state.leaves.push(leaf(3));
        });
        await expect(executeDeletionPlan(plan, remove)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(remove.mock.calls).toEqual([["episode-1"]]);
        expect(f.state.leaves.map((item) => item.id)).toEqual(["episode-2", "episode-3"]);
    });

    it("rejects unknown new episodes already present in the initial inventory", async () => {
        const f = fixture();
        remote.inventory.mockResolvedValue({ seriesId: "series-1", episodes: [leaf(), leaf(2)] });
        await expect(prepare(f)).rejects.toBeInstanceOf(DeleteSafetyError);
    });

    it("does not fall back to display metadata after a strict provider failure", async () => {
        const f = fixture();
        remote.show.mockRejectedValue(new Error("provider unavailable"));
        remote.cachedShow.mockResolvedValue({ id: 100 });
        await expect(prepare(f)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(remote.cachedShow).not.toHaveBeenCalled();
        expect(remote.inventory).not.toHaveBeenCalled();
    });

    it("rejects watched-state changes while remote evidence is being collected", async () => {
        const f = fixture();
        remote.inventory.mockImplementation(async () => {
            f.state.local[0]!.watched = false;
            return { seriesId: "series-1", episodes: [leaf()] };
        });
        await expect(prepare(f)).rejects.toBeInstanceOf(DeleteSafetyError);
    });

    it.each(["cancel", "exclude", "disable", "library", "identity", "watched", "key"])(
        "refuses execution after %s changes",
        async (change) => {
            const f = fixture();
            const plan = await prepare(f);
            if (change === "cancel") f.state.queue = [];
            if (change === "exclude")
                f.state.exclusions.push({ seasonNumber: null, mode: "never", deferUntil: null });
            if (change === "disable") f.state.settings.enabled = false;
            if (change === "library") f.state.settings.libraries = '["lib2"]';
            if (change === "identity") f.state.showTmdbId = 101;
            if (change === "watched") f.state.local[0]!.watched = false;
            if (change === "key") f.state.settings.key = "rotated";
            const remove = vi.fn();
            await expect(executeDeletionPlan(plan, remove)).rejects.toBeInstanceOf(
                DeleteSafetyError,
            );
            expect(remove).not.toHaveBeenCalled();
        },
    );

    it("rechecks local exclusions after the final leaf GET", async () => {
        const f = fixture();
        const plan = await prepare(f);
        remote.verify.mockImplementation(async () => {
            f.state.exclusions.push({ seasonNumber: 1, mode: "never", deferUntil: null });
        });
        const remove = vi.fn();
        await expect(executeDeletionPlan(plan, remove)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(remove).not.toHaveBeenCalled();
    });

    it("stops remaining leaves after an observed identity change", async () => {
        const f = fixture(2);
        const plan = await prepare(f);
        remote.verify.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("changed"));
        const remove = vi.fn(async (id: string) => {
            f.state.leaves = f.state.leaves.filter((item) => item.id !== id);
        });
        await expect(executeDeletionPlan(plan, remove)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(remove.mock.calls).toEqual([["episode-1"]]);
        await expect(executeDeletionPlan(plan, remove)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(remove).toHaveBeenCalledTimes(1);
    });

    it("expires evidence even when the last local query consumes the time budget", async () => {
        const f = fixture();
        const plan = await prepare(f);
        let reads = 0;
        f.state.onSettingsRead = () => {
            if (++reads === 2) vi.setSystemTime(NOW.getTime() + DELETE_PROOF_MAX_AGE_MS);
        };
        const remove = vi.fn();
        await expect(executeDeletionPlan(plan, remove)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(remove).not.toHaveBeenCalled();
    });

    it("rejects a caller-forged plan without running its callback", async () => {
        const remove = vi.fn();
        const forged: DeletionPlan = { leaves: [leaf()], assertCurrent: vi.fn() };
        await expect(executeDeletionPlan(forged, remove)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(remove).not.toHaveBeenCalled();
        expect(forged.assertCurrent).not.toHaveBeenCalled();
    });

    it("does not let caller argument mutation retarget the prepared plan", async () => {
        const f = fixture();
        const configuration = { ...cfg };
        const requested = { ...target };
        const options = { queueId: 10, requireEnabled: true };
        const plan = await prepareDeletion(f.db, configuration, 1, ["lib1"], requested, options);
        configuration.url = "http://wrong.invalid";
        requested.showId = 99;
        options.queueId = 999;
        const remove = vi.fn().mockResolvedValue(undefined);
        await executeDeletionPlan(plan, remove);
        expect(remove.mock.calls).toEqual([["episode-1"]]);
        expect(remote.verify).toHaveBeenLastCalledWith(cfg, plan.leaves[0]);
    });

    it("manual execution may bypass the automatic switch but not an exclusion", async () => {
        const f = fixture();
        f.state.settings.enabled = false;
        const plan = await prepare(f, target, false);
        f.state.exclusions.push({ seasonNumber: 1, mode: "never", deferUntil: null });
        const remove = vi.fn();
        await expect(executeDeletionPlan(plan, remove)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(remove).not.toHaveBeenCalled();
    });

    it("refuses unreadable local state rather than treating it as an empty result", async () => {
        const f = fixture();
        f.state.failTable = episodes;
        await expect(prepare(f)).rejects.toBeInstanceOf(DeleteSafetyError);
    });

    it("validates a movie leaf and refuses a later rewatch", async () => {
        const f = fixture();
        f.state.queue = [{ showId: null, movieId: 7, seasonNumber: null }];
        const plan = await prepare(f, movieTarget);
        f.state.latest = NOW;
        const remove = vi.fn();
        await expect(executeDeletionPlan(plan, remove)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(remove).not.toHaveBeenCalled();
    });

    it("retains the thirty-day movie boundary and rejects a different movie identity", async () => {
        const f = fixture();
        f.state.queue = [{ showId: null, movieId: 7, seasonNumber: null }];
        f.state.latest = new Date(NOW.getTime() - 30 * 86_400_000);
        await expect(prepare(f, movieTarget)).rejects.toBeInstanceOf(DeleteSafetyError);
        f.state.latest = new Date("2026-08-01T00:00:00.000Z");
        remote.movieLeaf.mockResolvedValue({
            id: "movie-1",
            tmdbId: 901,
            type: "Movie",
            seriesId: null,
            seasonNumber: null,
            episodeNumber: null,
            fingerprint: "1".repeat(64),
        });
        await expect(prepare(f, movieTarget)).rejects.toBeInstanceOf(DeleteSafetyError);
    });
});
