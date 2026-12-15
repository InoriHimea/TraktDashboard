import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    isSeasonEligible,
    isMovieEligible,
    buildExclusionIndex,
    parseJellyfinDeleteStatus,
    annotate500Error,
    SEASON_DELETE_BUFFER_DAYS,
    MOVIE_DELETE_BUFFER_DAYS,
    DEFER_AFTER_500_DAYS,
} from "../jellyfin-auto-delete-rules.js";

const DAY_MS = 24 * 60 * 60 * 1000;

// ─── Pure rules ────────────────────────────────────────────────────────────────

describe("isSeasonEligible", () => {
    const now = Date.now();
    const finishedLongAgo = new Date(now - (SEASON_DELETE_BUFFER_DAYS + 1) * DAY_MS).toISOString();
    const base = { seasonTotal: 10, airedCount: 10, watched: 10, lastAirDate: finishedLongAgo };

    it("accepts a fully aired, fully watched season past the buffer", () => {
        expect(isSeasonEligible(base, now)).toBe(true);
    });

    it("rejects when the season has not fully aired (still airing weekly)", () => {
        expect(isSeasonEligible({ ...base, airedCount: 9 }, now)).toBe(false);
    });

    it("rejects when not all episodes are watched", () => {
        expect(isSeasonEligible({ ...base, watched: 9 }, now)).toBe(false);
    });

    it("rejects inside the 7-day buffer and accepts just past it", () => {
        const justInside = new Date(
            now - SEASON_DELETE_BUFFER_DAYS * DAY_MS + 60_000,
        ).toISOString();
        const justPast = new Date(now - SEASON_DELETE_BUFFER_DAYS * DAY_MS - 60_000).toISOString();
        expect(isSeasonEligible({ ...base, lastAirDate: justInside }, now)).toBe(false);
        expect(isSeasonEligible({ ...base, lastAirDate: justPast }, now)).toBe(true);
    });

    it("rejects unknown season totals and missing air dates", () => {
        expect(isSeasonEligible({ ...base, seasonTotal: 0 }, now)).toBe(false);
        expect(isSeasonEligible({ ...base, lastAirDate: null }, now)).toBe(false);
    });
});

describe("isMovieEligible", () => {
    const now = Date.now();

    it("accepts a watch older than the 30-day buffer", () => {
        const old = new Date(now - (MOVIE_DELETE_BUFFER_DAYS + 1) * DAY_MS).toISOString();
        expect(isMovieEligible(old, now)).toBe(true);
    });

    it("rejects a recent watch — a rewatch resets the clock", () => {
        const recent = new Date(now - 2 * DAY_MS).toISOString();
        expect(isMovieEligible(recent, now)).toBe(false);
    });

    it("rejects null (never watched)", () => {
        expect(isMovieEligible(null, now)).toBe(false);
    });
});

describe("buildExclusionIndex", () => {
    it("season exclusion blocks whole-show queueing, whole-show exclusion blocks its seasons", () => {
        const idx = buildExclusionIndex([
            { showId: 1, movieId: null, seasonNumber: 2 }, // season-level
            { showId: 9, movieId: null, seasonNumber: null }, // whole-show
            { showId: null, movieId: 42, seasonNumber: null }, // movie
        ]);
        // Any exclusion on the show blocks whole-show queueing (Phase 1a checks excludedShowIds).
        expect(idx.excludedShowIds.has(1)).toBe(true);
        expect(idx.excludedShowIds.has(9)).toBe(true);
        // Season checks: only the protected season of show 1; every season of show 9.
        expect(idx.isSeasonExcluded(1, 2)).toBe(true);
        expect(idx.isSeasonExcluded(1, 3)).toBe(false);
        expect(idx.isSeasonExcluded(9, 1)).toBe(true);
        expect(idx.excludedMovieIds.has(42)).toBe(true);
    });

    it("add() registers mid-run defers so the same run's Phase 1 sees them", () => {
        const idx = buildExclusionIndex([]);
        expect(idx.excludedShowIds.has(5)).toBe(false);
        idx.add({ showId: 5, movieId: null, seasonNumber: null });
        expect(idx.excludedShowIds.has(5)).toBe(true);
        expect(idx.isSeasonExcluded(5, 1)).toBe(true);
    });
});

describe("parseJellyfinDeleteStatus / annotate500Error", () => {
    it("extracts the HTTP status from deleteJellyfinItem's error message", () => {
        expect(parseJellyfinDeleteStatus("Jellyfin delete failed: 500")).toBe(500);
        expect(parseJellyfinDeleteStatus("Jellyfin delete failed: 401")).toBe(401);
        expect(parseJellyfinDeleteStatus("fetch failed")).toBeNull();
    });

    it("annotation names the upstream issue and the defer window", () => {
        const msg = annotate500Error(500);
        expect(msg).toContain("jellyfin#16975");
        expect(msg).toContain(`${DEFER_AFTER_500_DAYS} days`);
    });
});

// ─── Leaf deletion integration (TD020 / N5-T10) ────────────────────────────────

const dbMockState = vi.hoisted(() => ({ db: null as any }));
const jellyfinMock = vi.hoisted(() => ({
    seriesMap: new Map<string, string>(),
    movieMap: new Map<string, string>(),
    fetchSeries: vi.fn(),
    fetchMovies: vi.fn(),
    findSeason: vi.fn(),
    deleteItem: vi.fn(),
}));
const preflightMock = vi.hoisted(() => ({ prepare: vi.fn(), execute: vi.fn() }));

vi.mock("@trakt-dashboard/db", async () => {
    const actual =
        await vi.importActual<typeof import("@trakt-dashboard/db")>("@trakt-dashboard/db");
    return { ...actual, getDb: () => dbMockState.db };
});

vi.mock("../../services/jellyfin.js", () => ({
    fetchJellyfinSeriesTmdbMap: jellyfinMock.fetchSeries,
    fetchJellyfinMoviesTmdbMap: jellyfinMock.fetchMovies,
    findJellyfinSeasonIdBySeriesId: jellyfinMock.findSeason,
    deleteJellyfinItem: jellyfinMock.deleteItem,
}));

// This suite tests the job's contract boundary, not preflight's external reads.
// The executor double below models its fixed-leaf/assert-before-delete contract.
vi.mock("../jellyfin-delete-preflight.js", () => ({
    prepareDeletion: preflightMock.prepare,
    executeDeletionPlan: preflightMock.execute,
}));

vi.mock("../../lib/encrypt.js", () => ({ decryptToken: () => "api-key" }));
vi.mock("../../lib/secret.js", () => ({ resolveApiSecret: () => "secret" }));
vi.mock("../../lib/push.js", () => ({
    sendPush: vi.fn(),
    isPushConfigured: () => false,
}));

class SelectBuilder {
    constructor(private result: unknown[]) {}
    from() {
        return this;
    }
    innerJoin() {
        return this;
    }
    leftJoin() {
        return this;
    }
    where() {
        return this;
    }
    orderBy() {
        return this;
    }
    groupBy() {
        return this;
    }
    then<T1, T2 = never>(
        ok?: ((v: unknown[]) => T1 | PromiseLike<T1>) | null,
        fail?: ((r: unknown) => T2 | PromiseLike<T2>) | null,
    ): Promise<T1 | T2> {
        return Promise.resolve(this.result).then(ok, fail);
    }
}

interface InsertRecord {
    table: unknown;
    values: Record<string, unknown>;
}
interface DeleteRecord {
    table: unknown;
    predicate: unknown;
}

class InsertBuilder {
    constructor(
        private state: { inserts: InsertRecord[] },
        private table: unknown,
    ) {}
    values(v: Record<string, unknown>) {
        this.state.inserts.push({ table: this.table, values: v });
        return this;
    }
    onConflictDoNothing() {
        return this;
    }
    returning() {
        return Promise.resolve([{ id: 999 }]);
    }
    then<T1, T2 = never>(
        ok?: ((v: unknown) => T1 | PromiseLike<T1>) | null,
        fail?: ((r: unknown) => T2 | PromiseLike<T2>) | null,
    ): Promise<T1 | T2> {
        return Promise.resolve(undefined).then(ok, fail);
    }
}

function createMockDb(selectResults: unknown[][]) {
    const state = {
        results: [...selectResults],
        inserts: [] as InsertRecord[],
        deletes: [] as DeleteRecord[],
        unexpectedSelects: 0,
    };
    return {
        state,
        select: () => {
            if (state.results.length === 0) {
                state.unexpectedSelects++;
                throw new Error("Unexpected select: bounded DB fixture exhausted");
            }
            return new SelectBuilder(state.results.shift()!);
        },
        insert: (table: unknown) => new InsertBuilder(state, table),
        delete: (table: unknown) => ({
            where: (predicate: unknown) => {
                state.deletes.push({ table, predicate });
                return Promise.resolve();
            },
        }),
    };
}

type DbState = ReturnType<typeof createMockDb>["state"];
type AssertCurrent = (leaf: { id: string }) => Promise<void>;
interface PlanFixture {
    leaves: readonly { id: string }[];
    assertCurrent: ReturnType<typeof vi.fn<AssertCurrent>>;
}

function makePlan(...itemIds: string[]): PlanFixture {
    return {
        leaves: Object.freeze(itemIds.map((id) => Object.freeze({ id }))),
        assertCurrent: vi.fn<AssertCurrent>().mockResolvedValue(undefined),
    };
}

const { runJellyfinAutoDelete, deleteQueueEntryNow } = await import("../jellyfin-auto-delete.js");
const { DeleteSafetyError } = await import("../jellyfin-delete-evidence.js");
const { jellyfinDeleteHistory, jellyfinDeleteExclusions, jellyfinDeleteQueue } =
    await import("@trakt-dashboard/db");

const userRow = {
    userId: 1,
    jellyfinUrl: "http://jf",
    jellyfinApiKey: "encrypted",
    jellyfinAutoDeleteLibraryIds: JSON.stringify(["lib1"]),
    displayLanguage: "zh-CN",
};
const cfg = { url: "http://jf", apiKey: "api-key" };
const safetyMessage = "Jellyfin deletion blocked by safety checks; queue entry retained";
interface QueueFixture {
    id: number;
    showId: number | null;
    movieId: number | null;
    seasonNumber: number | null;
    tmdbId: number;
    title: string;
}
const showQueueEntry: QueueFixture = {
    id: 10,
    showId: 5,
    movieId: null,
    seasonNumber: null,
    tmdbId: 100,
    title: "Test Show",
};
const seasonQueueEntry: QueueFixture = { ...showQueueEntry, id: 11, seasonNumber: 1 };
const movieQueueEntry: QueueFixture = {
    id: 12,
    showId: null,
    movieId: 42,
    seasonNumber: null,
    tmdbId: 200,
    title: "Test Movie",
};
const completedShow = { showId: 5, tmdbId: 100, title: "Test Show" };
const oldDate = () => new Date(Date.now() - 40 * DAY_MS).toISOString();
const eligibleSeason = () => ({
    ...completedShow,
    seasonNumber: 1,
    seasonTotal: 2,
    airedCount: 2,
    watched: 2,
    lastAirDate: oldDate(),
});
const watchedMovie = () => ({
    movieId: 42,
    tmdbId: 200,
    title: "Test Movie",
    lastWatchedAt: oldDate(),
});

interface RunFixture {
    exclusions?: unknown[];
    pendingShows?: unknown[];
    pendingMovies?: unknown[];
    completedShows?: unknown[];
    userShowIds?: unknown[];
    seasonStats?: unknown[];
    watchedMovies?: unknown[];
}

// Exactly seven known selects, plus seasonStats only when userShowIds is nonempty.
// Empty defaults describe these bounded queries; createMockDb never invents results.
function mockRun(fixture: RunFixture = {}): DbState {
    const userShowIds = fixture.userShowIds ?? [];
    const results = [
        [userRow],
        fixture.exclusions ?? [],
        fixture.pendingShows ?? [showQueueEntry],
        fixture.pendingMovies ?? [],
        fixture.completedShows ?? [completedShow],
        userShowIds,
    ];
    if (userShowIds.length > 0) results.push(fixture.seasonStats ?? []);
    results.push(fixture.watchedMovies ?? []);
    dbMockState.db = createMockDb(results);
    return dbMockState.db.state;
}

function mockPendingEntry(entry: QueueFixture): DbState {
    return mockRun({
        pendingShows: entry.showId === null ? [] : [entry],
        pendingMovies: entry.movieId === null ? [] : [entry],
        completedShows: [],
    });
}

function mockDeleteNow(entry: QueueFixture): DbState {
    dbMockState.db = createMockDb([
        [userRow],
        [entry],
        [{ tmdbId: entry.tmdbId, title: entry.title }],
    ]);
    return dbMockState.db.state;
}

function target(entry: QueueFixture) {
    return {
        showId: entry.showId,
        movieId: entry.movieId,
        tmdbId: entry.tmdbId,
        seasonNumber: entry.seasonNumber,
    };
}
function history(state: DbState) {
    return state.inserts.filter((i) => i.table === jellyfinDeleteHistory);
}
function queueInserts(state: DbState) {
    return state.inserts.filter((i) => i.table === jellyfinDeleteQueue);
}
function queueDeletes(state: DbState) {
    return state.deletes.filter((i) => i.table === jellyfinDeleteQueue);
}
function exclusionInserts(state: DbState) {
    return state.inserts.filter((i) => i.table === jellyfinDeleteExclusions);
}
function deletedIds() {
    return jellyfinMock.deleteItem.mock.calls.map((call) => call[1]);
}
function expectSingleCall(mock: ReturnType<typeof vi.fn>, ...args: unknown[]) {
    expect(mock).toHaveBeenCalledTimes(1);
    expect(mock).toHaveBeenCalledWith(...args);
}
function expectSafetyFailure(state: DbState) {
    expect(history(state)).toHaveLength(1);
    expect(history(state)[0].values).toMatchObject({
        status: "failed",
        errorMessage: safetyMessage,
    });
    expect(queueDeletes(state)).toHaveLength(0);
    expect(exclusionInserts(state)).toHaveLength(0);
}

beforeEach(() => {
    dbMockState.db = null;
    jellyfinMock.seriesMap = new Map([["100", "series-abc"]]);
    jellyfinMock.movieMap = new Map();
    jellyfinMock.fetchSeries.mockReset().mockImplementation(async () => jellyfinMock.seriesMap);
    jellyfinMock.fetchMovies.mockReset().mockImplementation(async () => jellyfinMock.movieMap);
    jellyfinMock.findSeason.mockReset().mockResolvedValue(null);
    jellyfinMock.deleteItem.mockReset().mockResolvedValue(undefined);
    preflightMock.prepare.mockReset().mockImplementation(async () => makePlan("episode-1"));
    preflightMock.execute
        .mockReset()
        .mockImplementation(
            async (plan: PlanFixture, deleteLeaf: (id: string) => Promise<void>) => {
                const fixedLeaves = [...plan.leaves];
                for (const leaf of fixedLeaves) {
                    await plan.assertCurrent(leaf);
                    await deleteLeaf(leaf.id);
                }
                return fixedLeaves.length;
            },
        );
});

afterEach(() => {
    if (dbMockState.db) {
        const state = dbMockState.db.state as DbState;
        // Also detect unexpected selects swallowed by the job's per-entry catches.
        expect(state.unexpectedSelects).toBe(0);
        expect(state.results).toHaveLength(0);
    }
});

describe("runJellyfinAutoDelete — N5-T10 auto-defer on 500", () => {
    it("500 → history annotated, defer exclusion written, same-run Phase 1 skips re-queue", async () => {
        jellyfinMock.deleteItem.mockRejectedValue(new Error("Jellyfin delete failed: 500"));
        const state = mockRun();

        expect(await runJellyfinAutoDelete()).toEqual({ deleted: 0, queued: 0 });
        expect(history(state)).toHaveLength(1);
        expect(history(state)[0].values.status).toBe("failed");
        expect(String(history(state)[0].values.errorMessage)).toContain("jellyfin#16975");
        expect(exclusionInserts(state)).toHaveLength(1);
        expect(exclusionInserts(state)[0].values).toMatchObject({
            userId: 1,
            showId: 5,
            seasonNumber: null,
            mode: "defer",
        });
        const deferUntil = (exclusionInserts(state)[0].values.deferUntil as Date).getTime();
        expect(Math.abs(deferUntil - (Date.now() + DEFER_AFTER_500_DAYS * DAY_MS))).toBeLessThan(
            60_000,
        );
        expect(queueInserts(state)).toHaveLength(0);
        expect(queueDeletes(state)).toHaveLength(1);
    });

    it("non-500 delete failure keeps the raw error and does NOT defer", async () => {
        jellyfinMock.deleteItem.mockRejectedValue(new Error("fetch failed"));
        const state = mockRun();

        expect(await runJellyfinAutoDelete()).toEqual({ deleted: 0, queued: 1 });
        expect(history(state)).toHaveLength(1);
        expect(history(state)[0].values.errorMessage).toBe("fetch failed");
        expect(exclusionInserts(state)).toHaveLength(0);
        // Existing retry behavior still needs a fresh successful admission preflight.
        expect(queueInserts(state)).toHaveLength(1);
        expect(preflightMock.prepare).toHaveBeenLastCalledWith(
            dbMockState.db,
            cfg,
            1,
            ["lib1"],
            target(showQueueEntry),
            { requireEnabled: true },
        );
    });

    it("successful delete uses an episode ID, records history and prunes the stale map", async () => {
        const state = mockRun();

        expect(await runJellyfinAutoDelete()).toEqual({ deleted: 1, queued: 0 });
        expectSingleCall(jellyfinMock.deleteItem, cfg, "episode-1");
        expect(history(state)).toHaveLength(1);
        expect(history(state)[0].values.status).toBe("deleted");
        expect(exclusionInserts(state)).toHaveLength(0);
        expect(queueInserts(state)).toHaveLength(0);
        expect(jellyfinMock.seriesMap.has("100")).toBe(false);
    });
});

const scopes = [
    { name: "whole show", entry: showQueueEntry, leafIds: ["episode-1", "episode-2"] },
    { name: "season", entry: seasonQueueEntry, leafIds: ["episode-s1-1", "episode-s1-2"] },
    { name: "movie", entry: movieQueueEntry, leafIds: ["movie-leaf-200"] },
];

describe("Phase 2 leaf plans", () => {
    it.each(scopes)(
        "$name uses only prepared leaves, even without a loose map entry",
        async ({ entry, leafIds }) => {
            jellyfinMock.seriesMap.clear();
            jellyfinMock.movieMap.clear();
            const plan = makePlan(...leafIds);
            preflightMock.prepare.mockResolvedValueOnce(plan);
            const state = mockPendingEntry(entry);
            jellyfinMock.deleteItem.mockImplementation(async () => {
                // No success audit or queue cleanup while a leaf is still in flight.
                expect(history(state)).toHaveLength(0);
                expect(queueDeletes(state)).toHaveLength(0);
            });

            expect(await runJellyfinAutoDelete()).toEqual({ deleted: 1, queued: 0 });
            expectSingleCall(
                preflightMock.prepare,
                dbMockState.db,
                cfg,
                1,
                ["lib1"],
                target(entry),
                { queueId: entry.id, requireEnabled: true },
            );
            expectSingleCall(preflightMock.execute, plan, expect.any(Function));
            expect(deletedIds()).toEqual(leafIds);
            expect(jellyfinMock.findSeason).not.toHaveBeenCalled();
            expect(plan.assertCurrent).toHaveBeenCalledTimes(leafIds.length);
            expect(history(state)).toHaveLength(1);
            expect(history(state)[0].values.status).toBe("deleted");
            expect(queueDeletes(state)).toHaveLength(1);
        },
    );

    it.each(scopes)(
        "$name preflight rejection retains the queue, without a 500 defer",
        async ({ entry }) => {
            // Even a reason containing a delete-500-looking string stays a safety failure.
            preflightMock.prepare.mockRejectedValue(
                new DeleteSafetyError("Jellyfin delete failed: 500; private evidence"),
            );
            const state = mockPendingEntry(entry);

            expect(await runJellyfinAutoDelete()).toEqual({ deleted: 0, queued: 0 });
            expect(jellyfinMock.deleteItem).not.toHaveBeenCalled();
            expect(preflightMock.execute).not.toHaveBeenCalled();
            expectSafetyFailure(state);
        },
    );

    it("an unclassified preflight read failure still retains the queue without auto-defer", async () => {
        preflightMock.prepare.mockRejectedValue(new Error("Jellyfin delete failed: 500"));
        const state = mockPendingEntry(showQueueEntry);

        expect(await runJellyfinAutoDelete()).toEqual({ deleted: 0, queued: 0 });
        expect(jellyfinMock.deleteItem).not.toHaveBeenCalled();
        expect(preflightMock.execute).not.toHaveBeenCalled();
        expectSafetyFailure(state);
    });

    it("an empty leaf plan cannot be recorded as a successful deletion", async () => {
        preflightMock.prepare.mockResolvedValueOnce(makePlan());
        const state = mockPendingEntry(showQueueEntry);

        expect(await runJellyfinAutoDelete()).toEqual({ deleted: 0, queued: 0 });
        expect(jellyfinMock.deleteItem).not.toHaveBeenCalled();
        expect(preflightMock.execute).not.toHaveBeenCalled();
        expectSafetyFailure(state);
    });

    it("a blocked whole-show plan neither clears nor executes sibling season entries", async () => {
        preflightMock.prepare.mockRejectedValue(new DeleteSafetyError("season excluded"));
        const state = mockRun({
            pendingShows: [showQueueEntry, seasonQueueEntry],
            completedShows: [],
        });

        expect(await runJellyfinAutoDelete()).toEqual({ deleted: 0, queued: 0 });
        expect(preflightMock.prepare).toHaveBeenCalledTimes(1);
        expect(jellyfinMock.deleteItem).not.toHaveBeenCalled();
        expectSafetyFailure(state);
    });

    it.each(scopes.slice(0, 2))(
        "$name assertCurrent rejection stops later leaves and retains the queue",
        async ({ entry }) => {
            const plan = makePlan("first-leaf", "changed-leaf", "later-leaf");
            plan.assertCurrent
                .mockResolvedValueOnce(undefined)
                .mockRejectedValueOnce(new DeleteSafetyError("evidence changed"));
            preflightMock.prepare.mockResolvedValueOnce(plan);
            const state = mockPendingEntry(entry);

            expect(await runJellyfinAutoDelete()).toEqual({ deleted: 0, queued: 0 });
            expectSingleCall(preflightMock.execute, plan, expect.any(Function));
            expect(deletedIds()).toEqual(["first-leaf"]);
            expect(plan.assertCurrent).toHaveBeenCalledTimes(2);
            expect(plan.assertCurrent).toHaveBeenNthCalledWith(1, plan.leaves[0]);
            expect(plan.assertCurrent).toHaveBeenNthCalledWith(2, plan.leaves[1]);
            expectSafetyFailure(state);
        },
    );

    it("a later leaf delete failure never counts the partially executed plan as deleted", async () => {
        preflightMock.prepare.mockResolvedValueOnce(
            makePlan("first-leaf", "bad-leaf", "later-leaf"),
        );
        jellyfinMock.deleteItem
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error("Jellyfin delete failed: 500"));
        const state = mockRun();

        expect(await runJellyfinAutoDelete()).toEqual({ deleted: 0, queued: 0 });
        expect(deletedIds()).toEqual(["first-leaf", "bad-leaf"]);
        expect(history(state)[0].values.status).toBe("failed");
        expect(exclusionInserts(state)).toHaveLength(1);
    });

    it("a blocked entry does not abort the next unrelated queue entry", async () => {
        const otherEntry = {
            ...showQueueEntry,
            id: 20,
            showId: 6,
            tmdbId: 101,
            title: "Other Show",
        };
        preflightMock.prepare
            .mockRejectedValueOnce(new DeleteSafetyError("stale metadata"))
            .mockResolvedValueOnce(makePlan("other-episode"));
        const state = mockRun({ pendingShows: [showQueueEntry, otherEntry], completedShows: [] });

        expect(await runJellyfinAutoDelete()).toEqual({ deleted: 1, queued: 0 });
        expect(deletedIds()).toEqual(["other-episode"]);
        expect(history(state).map((i) => i.values.status)).toEqual(["failed", "deleted"]);
        expect(queueDeletes(state)).toHaveLength(1);
        expect(exclusionInserts(state)).toHaveLength(0);
    });

    it("a deleted movie is not re-queued from the same-run snapshot", async () => {
        jellyfinMock.movieMap.set("200", "old-movie-map-id");
        preflightMock.prepare.mockResolvedValueOnce(makePlan("verified-movie-leaf"));
        const state = mockRun({
            pendingShows: [],
            pendingMovies: [movieQueueEntry],
            completedShows: [],
            watchedMovies: [watchedMovie()],
        });

        expect(await runJellyfinAutoDelete()).toEqual({ deleted: 1, queued: 0 });
        expect(deletedIds()).toEqual(["verified-movie-leaf"]);
        expect(jellyfinMock.movieMap.has("200")).toBe(false);
        expect(queueInserts(state)).toHaveLength(0);
        expect(preflightMock.prepare).toHaveBeenCalledTimes(1);
    });

    it("a deleted season is not re-queued, but another eligible season may be queued", async () => {
        const state = mockRun({
            pendingShows: [seasonQueueEntry],
            completedShows: [],
            userShowIds: [{ showId: 5 }],
            seasonStats: [eligibleSeason(), { ...eligibleSeason(), seasonNumber: 2 }],
        });

        expect(await runJellyfinAutoDelete()).toEqual({ deleted: 1, queued: 1 });
        expect(queueInserts(state)).toHaveLength(1);
        expect(queueInserts(state)[0].values).toMatchObject({ showId: 5, seasonNumber: 2 });
        expect(preflightMock.prepare).toHaveBeenCalledTimes(2);
        expect(preflightMock.prepare).toHaveBeenLastCalledWith(
            dbMockState.db,
            cfg,
            1,
            ["lib1"],
            { ...target(seasonQueueEntry), seasonNumber: 2 },
            { requireEnabled: true },
        );
    });
});

describe("deleteQueueEntryNow leaf plans", () => {
    it.each(scopes)(
        "$name bypasses only automatic enablement, never the leaf plan",
        async ({ entry, leafIds }) => {
            const plan = makePlan(...leafIds);
            preflightMock.prepare.mockResolvedValueOnce(plan);
            const state = mockDeleteNow(entry);

            expect(await deleteQueueEntryNow(1, entry.id)).toEqual({
                status: "deleted",
                errorMessage: undefined,
            });
            expectSingleCall(
                preflightMock.prepare,
                dbMockState.db,
                cfg,
                1,
                ["lib1"],
                target(entry),
                { queueId: entry.id, requireEnabled: false },
            );
            expectSingleCall(preflightMock.execute, plan, expect.any(Function));
            expect(deletedIds()).toEqual(leafIds);
            expect(jellyfinMock.fetchSeries).not.toHaveBeenCalled();
            expect(jellyfinMock.fetchMovies).not.toHaveBeenCalled();
            expect(jellyfinMock.findSeason).not.toHaveBeenCalled();
            expect(history(state)[0].values.status).toBe("deleted");
            expect(queueDeletes(state)).toHaveLength(1);
        },
    );

    it.each(scopes)(
        "$name safety rejection returns failed and retains every queue entry",
        async ({ entry }) => {
            preflightMock.prepare.mockRejectedValue(
                new DeleteSafetyError("Jellyfin delete failed: 500; private evidence"),
            );
            const state = mockDeleteNow(entry);

            expect(await deleteQueueEntryNow(1, entry.id)).toEqual({
                status: "failed",
                errorMessage: safetyMessage,
            });
            expectSingleCall(
                preflightMock.prepare,
                dbMockState.db,
                cfg,
                1,
                ["lib1"],
                target(entry),
                { queueId: entry.id, requireEnabled: false },
            );
            expect(jellyfinMock.deleteItem).not.toHaveBeenCalled();
            expect(preflightMock.execute).not.toHaveBeenCalled();
            expectSafetyFailure(state);
        },
    );

    it("an unclassified preflight read failure returns failed without clearing the queue", async () => {
        preflightMock.prepare.mockRejectedValue(new Error("Jellyfin delete failed: 500"));
        const state = mockDeleteNow(seasonQueueEntry);

        expect(await deleteQueueEntryNow(1, 11)).toEqual({
            status: "failed",
            errorMessage: safetyMessage,
        });
        expect(jellyfinMock.deleteItem).not.toHaveBeenCalled();
        expect(preflightMock.execute).not.toHaveBeenCalled();
        expectSafetyFailure(state);
    });

    it("an empty leaf plan returns failed without clearing the queue", async () => {
        preflightMock.prepare.mockResolvedValueOnce(makePlan());
        const state = mockDeleteNow(showQueueEntry);

        expect(await deleteQueueEntryNow(1, 10)).toEqual({
            status: "failed",
            errorMessage: safetyMessage,
        });
        expect(jellyfinMock.deleteItem).not.toHaveBeenCalled();
        expect(preflightMock.execute).not.toHaveBeenCalled();
        expectSafetyFailure(state);
    });

    it("assertCurrent rejection after one leaf returns failed and stops the rest", async () => {
        const plan = makePlan("first-episode", "changed-episode", "later-episode");
        plan.assertCurrent
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new DeleteSafetyError("new exclusion"));
        preflightMock.prepare.mockResolvedValueOnce(plan);
        const state = mockDeleteNow(seasonQueueEntry);

        expect(await deleteQueueEntryNow(1, 11)).toEqual({
            status: "failed",
            errorMessage: safetyMessage,
        });
        expectSingleCall(preflightMock.execute, plan, expect.any(Function));
        expect(deletedIds()).toEqual(["first-episode"]);
        expect(plan.assertCurrent).toHaveBeenCalledTimes(2);
        expectSafetyFailure(state);
    });

    it("a real leaf-delete 500 still writes the existing defer and audit", async () => {
        jellyfinMock.deleteItem.mockRejectedValue(new Error("Jellyfin delete failed: 500"));
        const state = mockDeleteNow(showQueueEntry);

        expect(await deleteQueueEntryNow(1, 10)).toEqual({
            status: "failed",
            errorMessage: annotate500Error(500),
        });
        expect(history(state)[0].values.status).toBe("failed");
        expect(exclusionInserts(state)).toHaveLength(1);
        expect(queueDeletes(state)).toHaveLength(1);
    });

    it("missing target metadata is a failed safety check, not a not_found cleanup", async () => {
        dbMockState.db = createMockDb([[userRow], [showQueueEntry], []]);
        const state = dbMockState.db.state as DbState;

        expect(await deleteQueueEntryNow(1, 10)).toEqual({
            status: "failed",
            errorMessage: safetyMessage,
        });
        expect(jellyfinMock.deleteItem).not.toHaveBeenCalled();
        expect(preflightMock.execute).not.toHaveBeenCalled();
        expectSafetyFailure(state);
    });
});

describe("Phase 1 admission preflight", () => {
    it("whole-show, season and movie inserts each require enabled preflight without queueId", async () => {
        jellyfinMock.seriesMap.set("101", "other-series");
        jellyfinMock.movieMap.set("200", "movie-container-snapshot");
        const season = { ...eligibleSeason(), showId: 6, tmdbId: 101, title: "Other Show" };
        const state = mockRun({
            pendingShows: [],
            userShowIds: [{ showId: 6 }],
            seasonStats: [season],
            watchedMovies: [watchedMovie()],
        });
        preflightMock.prepare.mockImplementation(async () => {
            // Admission must precede its corresponding insert, not follow it.
            expect(queueInserts(state)).toHaveLength(preflightMock.prepare.mock.calls.length - 1);
            return makePlan("not-executed");
        });

        expect(await runJellyfinAutoDelete()).toEqual({ deleted: 0, queued: 3 });
        const targets = [
            target(showQueueEntry),
            { ...target(seasonQueueEntry), showId: 6, tmdbId: 101 },
            target(movieQueueEntry),
        ];
        for (const [index, candidate] of targets.entries()) {
            expect(preflightMock.prepare).toHaveBeenNthCalledWith(
                index + 1,
                dbMockState.db,
                cfg,
                1,
                ["lib1"],
                candidate,
                { requireEnabled: true },
            );
        }
        expect(queueInserts(state)).toHaveLength(3);
        expect(preflightMock.execute).not.toHaveBeenCalled();
        expect(jellyfinMock.deleteItem).not.toHaveBeenCalled();
        expect(history(state)).toHaveLength(0);
    });

    it.each(["safety", "read"])(
        "%s failures do not enqueue any rejected scope or abort later candidates",
        async (kind) => {
            jellyfinMock.seriesMap.set("101", "series-101");
            jellyfinMock.seriesMap.set("102", "series-102");
            jellyfinMock.movieMap = new Map([
                ["200", "movie-200"],
                ["201", "movie-201"],
            ]);
            const season = { ...eligibleSeason(), showId: 7, tmdbId: 102, title: "Season Show" };
            const state = mockRun({
                pendingShows: [],
                completedShows: [completedShow, { showId: 6, tmdbId: 101, title: "Other Show" }],
                userShowIds: [{ showId: 7 }],
                seasonStats: [season, { ...season, seasonNumber: 2 }],
                watchedMovies: [watchedMovie(), { ...watchedMovie(), movieId: 43, tmdbId: 201 }],
            });
            const error =
                kind === "safety"
                    ? new DeleteSafetyError("insufficient evidence")
                    : new Error("metadata read failed");
            preflightMock.prepare
                .mockRejectedValueOnce(error)
                .mockResolvedValueOnce(makePlan("safe-show"))
                .mockRejectedValueOnce(error)
                .mockResolvedValueOnce(makePlan("safe-season"))
                .mockRejectedValueOnce(error)
                .mockResolvedValueOnce(makePlan("safe-movie"));

            expect(await runJellyfinAutoDelete()).toEqual({ deleted: 0, queued: 3 });
            expect(preflightMock.prepare).toHaveBeenCalledTimes(6);
            expect(queueInserts(state).map((i) => i.values)).toEqual([
                { userId: 1, showId: 6, seasonNumber: null },
                { userId: 1, showId: 7, seasonNumber: 2 },
                { userId: 1, movieId: 43, seasonNumber: null },
            ]);
            expect(preflightMock.execute).not.toHaveBeenCalled();
            expect(jellyfinMock.deleteItem).not.toHaveBeenCalled();
            expect(history(state)).toHaveLength(0);
            expect(exclusionInserts(state)).toHaveLength(0);
        },
    );
});
