import { beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------

const dbMockState = vi.hoisted(() => ({ db: null as unknown }));
const traktMockState = vi.hoisted(() => ({ client: null as unknown }));
const tmdbMockState = vi.hoisted(() => ({
    getTmdbMovie: vi.fn(),
    getTmdbShow: vi.fn(),
    getTmdbSeason: vi.fn(),
}));
const i18nMockState = vi.hoisted(() => ({
    buildLanguageFallbackChain: vi.fn(() => [] as string[]),
}));

vi.mock("@trakt-dashboard/db", async () => {
    const actual =
        await vi.importActual<typeof import("@trakt-dashboard/db")>("@trakt-dashboard/db");
    return { ...actual, getDb: () => dbMockState.db };
});

vi.mock("../services/trakt.js", () => ({
    getTraktClient: () => traktMockState.client,
}));

vi.mock("../services/tmdb.js", () => ({
    getTmdbMovie: tmdbMockState.getTmdbMovie,
    getTmdbShow: tmdbMockState.getTmdbShow,
    getTmdbSeason: tmdbMockState.getTmdbSeason,
}));

vi.mock("@trakt-dashboard/i18n", () => ({
    buildLanguageFallbackChain: i18nMockState.buildLanguageFallbackChain,
}));

// ---------------------------------------------------------------------------
// DB builder stubs — table-reference-dispatched (as in sync-force.test.ts),
// since triggerFullSync/triggerIncrementalSync call the same shared, same-
// module private helpers (upsertShowFromTrakt, syncSingleShow, syncMovies,
// syncWatchlist, syncRatings, syncUserCollection) that a spy/mock cannot
// intercept. Empty collections and minimal synthetic metadata keep the tests
// focused on orchestration, while failure cases still traverse episode
// resolution and progress writes. The remaining per-show behavior is covered
// by sync-force.test.ts (forceSyncShow).
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
type Queue = Row[][];

class SelectBuilder implements PromiseLike<Row[]> {
    private table: unknown;
    constructor(private queues: Map<unknown, Queue>) {}
    from(t: unknown) {
        this.table = t;
        return this;
    }
    innerJoin() {
        return this;
    }
    where() {
        return this;
    }
    orderBy() {
        return this;
    }
    limit() {
        return this;
    }
    offset() {
        return this;
    }
    for() {
        return this;
    }
    then<T1 = Row[], T2 = never>(
        ok?: ((value: Row[]) => T1 | PromiseLike<T1>) | null,
        fail?: ((reason: unknown) => T2 | PromiseLike<T2>) | null,
    ): Promise<T1 | T2> {
        const q = this.queues.get(this.table);
        return Promise.resolve(q?.shift() ?? []).then(ok, fail);
    }
}

class InsertBuilder implements PromiseLike<Row[]> {
    constructor(
        private queues: Map<unknown, Queue>,
        private table: unknown,
        private captured: Array<{ table: unknown; values: unknown }>,
    ) {}
    values(v: unknown) {
        this.captured.push({ table: this.table, values: v });
        return this;
    }
    onConflictDoUpdate() {
        return this;
    }
    onConflictDoNothing() {
        return this;
    }
    returning() {
        return this;
    }
    then<T1 = Row[], T2 = never>(
        ok?: ((value: Row[]) => T1 | PromiseLike<T1>) | null,
        fail?: ((reason: unknown) => T2 | PromiseLike<T2>) | null,
    ): Promise<T1 | T2> {
        const q = this.queues.get(this.table);
        return Promise.resolve(q?.shift() ?? []).then(ok, fail);
    }
}

class UpdateBuilder implements PromiseLike<Row[]> {
    constructor(
        private queues: Map<unknown, Queue>,
        private table: unknown,
        private captured: Array<{ table: unknown; set: unknown }>,
    ) {}
    set(v: unknown) {
        this.captured.push({ table: this.table, set: v });
        return this;
    }
    where() {
        return this;
    }
    returning() {
        return this;
    }
    then<T1 = Row[], T2 = never>(
        ok?: ((value: Row[]) => T1 | PromiseLike<T1>) | null,
        fail?: ((reason: unknown) => T2 | PromiseLike<T2>) | null,
    ): Promise<T1 | T2> {
        const q = this.queues.get(this.table);
        return Promise.resolve(q?.shift() ?? []).then(ok, fail);
    }
}

class NoopWriteBuilder implements PromiseLike<Row[]> {
    where() {
        return this;
    }
    then<T1 = Row[], T2 = never>(
        ok?: ((value: Row[]) => T1 | PromiseLike<T1>) | null,
        fail?: ((reason: unknown) => T2 | PromiseLike<T2>) | null,
    ): Promise<T1 | T2> {
        return Promise.resolve([]).then(ok, fail);
    }
}

function createMockDb() {
    const selectQueues = new Map<unknown, Queue>();
    const insertQueues = new Map<unknown, Queue>();
    const updateQueues = new Map<unknown, Queue>();
    const updatesCaptured: Array<{ table: unknown; set: unknown }> = [];
    const insertsCaptured: Array<{ table: unknown; values: unknown }> = [];
    return {
        __selectQueues: selectQueues,
        __insertQueues: insertQueues,
        __updateQueues: updateQueues,
        __updatesCaptured: updatesCaptured,
        __insertsCaptured: insertsCaptured,
        select: vi.fn(() => new SelectBuilder(selectQueues)),
        selectDistinct: vi.fn(() => new SelectBuilder(selectQueues)),
        insert: vi.fn((table: unknown) => new InsertBuilder(insertQueues, table, insertsCaptured)),
        update: vi.fn((table: unknown) => new UpdateBuilder(updateQueues, table, updatesCaptured)),
        delete: vi.fn(() => new NoopWriteBuilder()),
        execute: vi.fn().mockResolvedValue([]),
        transaction: vi.fn(async function (
            this: unknown,
            callback: (tx: unknown) => Promise<unknown>,
        ) {
            return callback(this);
        }),
    };
}

function queueSelect(db: ReturnType<typeof createMockDb>, table: unknown, rows: Row[]) {
    const q = db.__selectQueues.get(table) ?? [];
    q.push(rows);
    db.__selectQueues.set(table, q);
}

function queueUpdate(db: ReturnType<typeof createMockDb>, table: unknown, rows: Row[]) {
    const q = db.__updateQueues.get(table) ?? [];
    q.push(rows);
    db.__updateQueues.set(table, q);
}

function createMockTrakt(overrides: Record<string, unknown> = {}) {
    return {
        getWatchedShows: vi.fn().mockResolvedValue([]),
        getWatchedMovies: vi.fn().mockResolvedValue([]),
        getMovieHistory: vi.fn().mockResolvedValue([]),
        getWatchlistShows: vi.fn().mockResolvedValue([]),
        getWatchlistMovies: vi.fn().mockResolvedValue([]),
        getRatingsShows: vi.fn().mockResolvedValue([]),
        getRatingsMovies: vi.fn().mockResolvedValue([]),
        getCollectionShows: vi.fn().mockResolvedValue([]),
        getCollectionMovies: vi.fn().mockResolvedValue([]),
        getHistory: vi.fn().mockResolvedValue([]),
        getShowDetail: vi.fn(),
        getSeasons: vi.fn().mockResolvedValue([]),
        getEpisodes: vi.fn().mockResolvedValue([]),
        getShowProgress: vi.fn().mockResolvedValue({ seasons: [] }),
        ...overrides,
    };
}

// ---------------------------------------------------------------------------
// Import under test
// ---------------------------------------------------------------------------

const { triggerFullSync, triggerIncrementalSync } = await import("../services/sync.js");
const {
    syncState: syncStateTable,
    userSettings: userSettingsTable,
    watchHistory: watchHistoryTable,
    movies: moviesTable,
    shows: showsTable,
    episodes: episodesTable,
    seasons: seasonsTable,
    watchResetCursors: watchResetCursorsTable,
} = await import("@trakt-dashboard/db");

const USER_ID = 7;

beforeEach(() => {
    dbMockState.db = createMockDb();
    traktMockState.client = createMockTrakt();
    tmdbMockState.getTmdbMovie.mockReset();
    tmdbMockState.getTmdbShow.mockReset().mockResolvedValue({ seasons: [] });
    tmdbMockState.getTmdbSeason.mockReset().mockResolvedValue({ episodes: [] });
    i18nMockState.buildLanguageFallbackChain.mockReset().mockReturnValue([]);
});

/** syncMovies (called by triggerFullSync directly, with all-empty Trakt
 * collections) issues exactly these two selects regardless of userId. */
function queueTrivialSyncMoviesSelects(db: ReturnType<typeof createMockDb>) {
    queueSelect(db, userSettingsTable, [{ displayLanguage: null }]);
    queueSelect(db, watchHistoryTable, []);
}

function makeTraktShowDetail() {
    return {
        title: "Test Show",
        year: 2020,
        overview: "overview",
        status: "Ended",
        first_aired: "2020-01-01",
        network: "Test",
        genres: [],
        ids: { trakt: 300, slug: "test-show", tvdb: 1, imdb: "tt1", tmdb: 100 },
    };
}

function queueShowMetadata(db: ReturnType<typeof createMockDb>, attempts = 1) {
    for (let attempt = 0; attempt < attempts; attempt++) {
        queueSelect(db, userSettingsTable, [{ displayLanguage: null }]);
    }
    db.__insertQueues.set(
        showsTable,
        Array.from({ length: attempts }, () => [{ id: 5 }]),
    );
}

function queueShowRecalc(db: ReturnType<typeof createMockDb>) {
    queueSelect(db, episodesTable, [{ count: 0 }]);
    queueSelect(db, watchResetCursorsTable, []);
    queueSelect(db, watchHistoryTable, []);
    queueSelect(db, watchHistoryTable, []);
    queueSelect(db, showsTable, [{ status: "ended" }]);
}

describe("triggerFullSync", () => {
    it("returns early without fetching anything when a sync is already running", async () => {
        const db = createMockDb();
        queueUpdate(db, syncStateTable, []); // markSyncRunning gate: not acquired
        dbMockState.db = db;

        await triggerFullSync(USER_ID);

        expect(traktMockState.client).toBeDefined();
        expect(
            (traktMockState.client as { getWatchedShows: ReturnType<typeof vi.fn> })
                .getWatchedShows,
        ).not.toHaveBeenCalled();
    });

    it("happy path: no watched shows, syncs sub-collections trivially, marks completed", async () => {
        const db = createMockDb();
        queueUpdate(db, syncStateTable, [{ id: 1 }]); // acquired
        queueTrivialSyncMoviesSelects(db);
        dbMockState.db = db;

        await expect(triggerFullSync(USER_ID)).resolves.toBeUndefined();

        const finalUpdate = db.__updatesCaptured.at(-1);
        expect(finalUpdate?.set).toMatchObject({ status: "completed" });
    });

    it("counts a show with no TMDB id as failed in the main loop without ever calling syncSingleShow there", async () => {
        const db = createMockDb();
        queueUpdate(db, syncStateTable, [{ id: 1 }]);
        queueTrivialSyncMoviesSelects(db);
        dbMockState.db = db;

        traktMockState.client = createMockTrakt({
            getWatchedShows: vi.fn().mockResolvedValue([
                {
                    show: { title: "No TMDB", ids: {} },
                    plays: 1,
                    last_watched_at: "",
                    last_updated_at: "",
                    seasons: [],
                },
            ]),
        });

        await triggerFullSync(USER_ID);

        // The main loop short-circuits on the missing tmdbId (never calling
        // syncSingleShow), but the retry pass has no such guard — it retries
        // every failed entry unconditionally, so the final recorded error
        // ends up being syncSingleShow's own "Missing Trakt id" guard
        // (this show also has no traktId) rather than the original
        // "Missing TMDB id", with retryCount bumped to 1.
        const finalUpdate = db.__updatesCaptured.at(-1);
        expect(finalUpdate?.set).toMatchObject({
            status: "error",
            error: expect.stringContaining("cursor retained"),
            failedShows: [
                { tmdbId: 0, title: "No TMDB", error: "Missing Trakt id", retryCount: 1 },
            ],
        });
        expect(finalUpdate?.set).not.toHaveProperty("lastSyncAt");
    });

    it("retries a failed show once and records retryCount when it fails again", async () => {
        const db = createMockDb();
        queueUpdate(db, syncStateTable, [{ id: 1 }]);
        queueTrivialSyncMoviesSelects(db);
        dbMockState.db = db;

        // tmdbId present (not short-circuited) but no traktId — syncSingleShow
        // throws "Missing Trakt id" immediately, before any DB/Trakt access,
        // on both the initial attempt and the retry.
        traktMockState.client = createMockTrakt({
            getWatchedShows: vi.fn().mockResolvedValue([
                {
                    show: { title: "No Trakt Id", ids: { tmdb: 500 } },
                    plays: 1,
                    last_watched_at: "",
                    last_updated_at: "",
                    seasons: [],
                },
            ]),
        });

        await triggerFullSync(USER_ID);

        const finalUpdate = db.__updatesCaptured.at(-1);
        expect(finalUpdate?.set).toMatchObject({
            status: "error",
            error: expect.stringContaining("cursor retained"),
            failedShows: [
                {
                    tmdbId: 500,
                    title: "No Trakt Id",
                    error: "Missing Trakt id",
                    retryCount: 1,
                },
            ],
        });
        expect(finalUpdate?.set).not.toHaveProperty("lastSyncAt");
    });

    it("retains the history cursor after progress writes fail on both attempts", async () => {
        const db = createMockDb();
        queueUpdate(db, syncStateTable, [{ id: 1 }]);
        queueShowMetadata(db, 2);
        queueTrivialSyncMoviesSelects(db);
        queueSelect(db, episodesTable, [{ id: 42 }]);
        queueSelect(db, episodesTable, [{ id: 42 }]);
        db.transaction.mockRejectedValue(new Error("history write failed"));
        dbMockState.db = db;
        traktMockState.client = createMockTrakt({
            getWatchedShows: vi.fn().mockResolvedValue([{ show: makeTraktShowDetail() }]),
            getShowDetail: vi.fn().mockResolvedValue(makeTraktShowDetail()),
            getShowProgress: vi.fn().mockResolvedValue({
                seasons: [
                    {
                        number: 1,
                        episodes: [
                            {
                                number: 1,
                                completed: true,
                                last_watched_at: "2026-01-02T00:00:00Z",
                            },
                        ],
                    },
                ],
            }),
        });

        await triggerFullSync(USER_ID);

        expect(db.transaction).toHaveBeenCalledTimes(2);
        expect(db.__insertsCaptured.filter((entry) => entry.table === watchHistoryTable)).toEqual(
            [],
        );
        expect(db.__updatesCaptured.at(-1)?.set).toMatchObject({
            status: "error",
            failedShows: [{ tmdbId: 100, error: "history write failed", retryCount: 1 }],
        });
        expect(db.__updatesCaptured.at(-1)?.set).not.toHaveProperty("lastSyncAt");
    });

    it("advances the cursor when the failed show succeeds on retry", async () => {
        const db = createMockDb();
        queueUpdate(db, syncStateTable, [{ id: 1 }]);
        queueShowMetadata(db, 2);
        queueTrivialSyncMoviesSelects(db);
        queueShowRecalc(db);
        dbMockState.db = db;
        traktMockState.client = createMockTrakt({
            getWatchedShows: vi.fn().mockResolvedValue([{ show: makeTraktShowDetail() }]),
            getShowDetail: vi
                .fn()
                .mockRejectedValueOnce(new Error("temporary metadata failure"))
                .mockResolvedValue(makeTraktShowDetail()),
        });

        const before = Date.now();
        await triggerFullSync(USER_ID);

        const finalSet = db.__updatesCaptured.at(-1)?.set as Row;
        expect(finalSet).toMatchObject({ status: "completed", failedShows: [] });
        expect((finalSet.lastSyncAt as Date).getTime()).toBeGreaterThanOrEqual(before);
    });

    it("sets status to error and re-throws when fetching watched shows fails", async () => {
        const db = createMockDb();
        queueUpdate(db, syncStateTable, [{ id: 1 }]);
        dbMockState.db = db;

        traktMockState.client = createMockTrakt({
            getWatchedShows: vi.fn().mockRejectedValue(new Error("trakt down")),
        });

        await expect(triggerFullSync(USER_ID)).rejects.toThrow("trakt down");

        const finalUpdate = db.__updatesCaptured.at(-1);
        expect(finalUpdate?.set).toMatchObject({ status: "error", error: "trakt down" });
    });
});

describe("triggerIncrementalSync", () => {
    it("returns early without fetching history when a sync is already running", async () => {
        const db = createMockDb();
        queueSelect(db, syncStateTable, []); // getSyncStatus
        queueUpdate(db, syncStateTable, []); // markSyncRunning gate: not acquired
        dbMockState.db = db;

        await triggerIncrementalSync(USER_ID);

        expect(
            (traktMockState.client as { getHistory: ReturnType<typeof vi.fn> }).getHistory,
        ).not.toHaveBeenCalled();
    });

    it("happy path: empty history, advances the cursor to now", async () => {
        const db = createMockDb();
        queueSelect(db, syncStateTable, []); // getSyncStatus — no prior state
        queueUpdate(db, syncStateTable, [{ id: 1 }]); // acquired
        dbMockState.db = db;

        const before = Date.now();
        await expect(triggerIncrementalSync(USER_ID)).resolves.toBeUndefined();

        const finalUpdate = db.__updatesCaptured.at(-1);
        expect(finalUpdate?.set).toMatchObject({ status: "completed" });
        const set = finalUpdate?.set as { lastSyncAt: Date };
        expect(set.lastSyncAt.getTime()).toBeGreaterThanOrEqual(before);
    });

    it.each([new Date("2025-12-31T00:00:00Z"), null])(
        "retains the previous cursor for an unresolved Trakt show id: %j",
        async (previousCursor) => {
            const db = createMockDb();
            queueSelect(db, syncStateTable, [{ lastSyncAt: previousCursor }]);
            queueUpdate(db, syncStateTable, [{ id: 1 }]);
            dbMockState.db = db;
            traktMockState.client = createMockTrakt({
                getHistory: vi.fn().mockResolvedValue([
                    {
                        id: 1,
                        watched_at: "2026-01-01T00:00:00.000Z",
                        action: "watch",
                        type: "episode",
                        show: { title: "X", year: 2020, ids: { tmdb: 100 } },
                        episode: { season: 1, number: 1, title: "Pilot", ids: {} },
                    },
                ]),
            });

            await triggerIncrementalSync(USER_ID);

            expect(
                db.__insertsCaptured.filter((entry) => entry.table === watchHistoryTable),
            ).toEqual([]);
            expect(db.__updatesCaptured.at(-1)?.set).toMatchObject({
                status: "error",
                error: expect.stringContaining("unresolved history"),
                lastSyncAt: previousCursor,
            });
        },
    );

    it.each([
        {
            label: "missing show TMDB id",
            entry: { type: "episode", show: { ids: { trakt: 300 } } },
        },
        {
            label: "missing movie Trakt id",
            entry: { type: "movie", movie: { ids: { tmdb: 100 } } },
        },
        { label: "unsupported media type", entry: { type: "unknown" } },
    ])("does not advance past $label", async ({ entry }) => {
        const cursor = new Date("2025-12-31T00:00:00Z");
        const db = createMockDb();
        queueSelect(db, syncStateTable, [{ lastSyncAt: cursor }]);
        queueUpdate(db, syncStateTable, [{ id: 1 }]);
        dbMockState.db = db;
        const client = createMockTrakt({
            getHistory: vi.fn().mockResolvedValue([
                {
                    id: 1,
                    watched_at: "2026-01-01T00:00:00Z",
                    ...entry,
                },
            ]),
        });
        traktMockState.client = client;

        await triggerIncrementalSync(USER_ID);

        expect(client.getShowDetail).not.toHaveBeenCalled();
        expect(db.__insertsCaptured.filter((value) => value.table === watchHistoryTable)).toEqual(
            [],
        );
        expect(db.__updatesCaptured.at(-1)?.set).toMatchObject({
            status: "error",
            error: expect.stringContaining("unresolved history"),
            lastSyncAt: cursor,
        });
    });

    it.each(["missing mapping", "missing source episode", "source failure", "empty insert"])(
        "retains the cursor when episode resolution returns null: %s",
        async (failure) => {
            const cursor = new Date("2025-12-31T00:00:00Z");
            const db = createMockDb();
            queueSelect(db, syncStateTable, [{ lastSyncAt: cursor }]);
            queueUpdate(db, syncStateTable, [{ id: 1 }]);
            queueShowMetadata(db);
            queueSelect(db, episodesTable, []);
            queueSelect(db, showsTable, [{ traktId: failure === "missing mapping" ? null : 300 }]);
            if (failure === "empty insert") queueSelect(db, seasonsTable, [{ id: 10 }]);
            queueShowRecalc(db);
            dbMockState.db = db;
            const getEpisodes =
                failure === "source failure"
                    ? vi.fn().mockRejectedValue(new Error("episode source failed"))
                    : vi
                          .fn()
                          .mockResolvedValue(
                              failure === "empty insert"
                                  ? [{ number: 1, ids: { trakt: 301, tmdb: 101 }, title: "Pilot" }]
                                  : [],
                          );
            traktMockState.client = createMockTrakt({
                getHistory: vi.fn().mockResolvedValue([
                    {
                        id: 1,
                        watched_at: "2026-01-01T00:00:00Z",
                        type: "episode",
                        show: makeTraktShowDetail(),
                        episode: { season: 1, number: 1 },
                    },
                ]),
                getShowDetail: vi.fn().mockResolvedValue(makeTraktShowDetail()),
                getEpisodes,
            });

            await triggerIncrementalSync(USER_ID);

            expect(getEpisodes).toHaveBeenCalledTimes(failure === "missing mapping" ? 0 : 1);
            expect(
                db.__insertsCaptured.filter((value) => value.table === watchHistoryTable),
            ).toEqual([]);
            expect(db.__updatesCaptured.at(-1)?.set).toMatchObject({
                status: "error",
                error: expect.stringContaining("unresolved history"),
                lastSyncAt: cursor,
            });
        },
    );

    it("does not weaken an earlier failure rollback when another entry is unresolved", async () => {
        const cursor = new Date("2026-01-03T00:00:00Z");
        const failedAt = "2026-01-02T00:00:00Z";
        const db = createMockDb();
        queueSelect(db, syncStateTable, [{ lastSyncAt: cursor }]);
        queueUpdate(db, syncStateTable, [{ id: 1 }]);
        dbMockState.db = db;
        traktMockState.client = createMockTrakt({
            getHistory: vi.fn().mockResolvedValue([
                { id: 1, type: "movie", watched_at: "2026-01-04T00:00:00Z", movie: { ids: {} } },
                {
                    id: 2,
                    type: "episode",
                    watched_at: failedAt,
                    show: makeTraktShowDetail(),
                    episode: { season: 1, number: 1 },
                },
            ]),
            getShowDetail: vi.fn().mockRejectedValue(new Error("metadata failed")),
        });

        await triggerIncrementalSync(USER_ID);

        expect(db.__updatesCaptured.at(-1)?.set).toMatchObject({
            status: "error",
            error: expect.stringContaining("unresolved history"),
            lastSyncAt: new Date(new Date(failedAt).getTime() - 1000),
        });
    });

    it("retains a null cursor when unresolved entries and a dated failure are mixed", async () => {
        const db = createMockDb();
        queueSelect(db, syncStateTable, [{ lastSyncAt: null }]);
        queueUpdate(db, syncStateTable, [{ id: 1 }]);
        dbMockState.db = db;
        traktMockState.client = createMockTrakt({
            getHistory: vi.fn().mockResolvedValue([
                { id: 1, type: "movie", watched_at: "2026-01-04T00:00:00Z", movie: { ids: {} } },
                {
                    id: 2,
                    type: "episode",
                    watched_at: "2026-01-02T00:00:00Z",
                    show: makeTraktShowDetail(),
                    episode: { season: 1, number: 1 },
                },
            ]),
            getShowDetail: vi.fn().mockRejectedValue(new Error("metadata failed")),
        });

        await triggerIncrementalSync(USER_ID);

        expect(db.__insertsCaptured.filter((value) => value.table === watchHistoryTable)).toEqual(
            [],
        );
        expect(db.__updatesCaptured.at(-1)?.set).toMatchObject({
            status: "error",
            error: expect.stringContaining("unresolved history"),
            lastSyncAt: null,
        });
    });

    it("continues later episodes in the same show after an unresolved episode", async () => {
        const cursor = new Date("2025-12-31T00:00:00Z");
        const db = createMockDb();
        queueSelect(db, syncStateTable, [{ lastSyncAt: cursor }]);
        queueUpdate(db, syncStateTable, [{ id: 1 }]);
        queueShowMetadata(db);
        queueSelect(db, episodesTable, []);
        queueSelect(db, showsTable, [{ traktId: 300 }]);
        queueSelect(db, episodesTable, [{ id: 43 }]);
        queueSelect(db, watchHistoryTable, []);
        queueSelect(db, watchHistoryTable, []);
        db.__insertQueues.set(watchHistoryTable, [[{ id: 901 }]]);
        queueShowRecalc(db);
        dbMockState.db = db;
        const client = createMockTrakt({
            getHistory: vi.fn().mockResolvedValue(
                [1, 2].map((number) => ({
                    id: number,
                    type: "episode",
                    watched_at: "2026-01-01T00:00:00Z",
                    show: makeTraktShowDetail(),
                    episode: { season: 1, number },
                })),
            ),
            getShowDetail: vi.fn().mockResolvedValue(makeTraktShowDetail()),
        });
        traktMockState.client = client;

        await triggerIncrementalSync(USER_ID);

        expect(client.getEpisodes).toHaveBeenCalledTimes(1);
        expect(db.transaction).toHaveBeenCalledTimes(1);
        const writes = db.__insertsCaptured.filter((value) => value.table === watchHistoryTable);
        expect(writes).toHaveLength(1);
        expect(writes[0].values).toMatchObject({
            userId: USER_ID,
            mediaType: "episode",
            episodeId: 43,
            traktPlayId: "2",
        });
        expect(db.__updatesCaptured.at(-1)?.set).toMatchObject({
            status: "error",
            error: expect.stringContaining("unresolved history"),
            lastSyncAt: cursor,
        });
    });

    it("continues identified history processing but retains the cursor for unresolved entries", async () => {
        const cursor = new Date("2025-12-31T00:00:00Z");
        const watchedAt = "2026-01-01T00:00:00Z";
        const db = createMockDb();
        queueSelect(db, syncStateTable, [{ lastSyncAt: cursor }]);
        queueUpdate(db, syncStateTable, [{ id: 1 }]);
        queueSelect(db, moviesTable, [{ id: 9 }]);
        queueSelect(db, watchHistoryTable, [
            {
                id: 50,
                userId: USER_ID,
                mediaType: "movie",
                movieId: 9,
                episodeId: null,
            },
        ]);
        queueSelect(db, watchHistoryTable, [{ count: 1, lastWatched: new Date(watchedAt) }]);
        dbMockState.db = db;
        traktMockState.client = createMockTrakt({
            getHistory: vi.fn().mockResolvedValue([
                { id: 1, type: "episode", watched_at: watchedAt, show: { ids: {} } },
                {
                    id: 900,
                    type: "movie",
                    watched_at: watchedAt,
                    movie: { title: "Test Movie", ids: { trakt: 300, tmdb: 100 } },
                },
            ]),
        });

        await triggerIncrementalSync(USER_ID);

        expect(db.__updatesCaptured.filter((value) => value.table === watchHistoryTable)).toEqual([
            { table: watchHistoryTable, set: { watchedAt: new Date(watchedAt) } },
        ]);
        expect(db.__updatesCaptured.at(-1)?.set).toMatchObject({
            status: "error",
            lastSyncAt: cursor,
        });
    });

    it("rolls the cursor back to just before the earliest failed entry", async () => {
        const db = createMockDb();
        queueSelect(db, syncStateTable, []);
        queueUpdate(db, syncStateTable, [{ id: 1 }]);
        dbMockState.db = db;

        const watchedAt = "2026-01-01T00:00:00.000Z";
        traktMockState.client = createMockTrakt({
            getHistory: vi.fn().mockResolvedValue([
                {
                    id: 1,
                    watched_at: watchedAt,
                    action: "watch",
                    type: "episode",
                    show: { title: "X", year: 2020, ids: { tmdb: 100, trakt: 300 } },
                    episode: { season: 1, number: 1, title: "Pilot", ids: {} },
                },
            ]),
            // upsertShowFromTrakt's very first Trakt call — rejecting here
            // makes the per-show closure's catch block fire without needing
            // any deeper DB mocking.
            getShowDetail: vi.fn().mockRejectedValue(new Error("trakt down")),
        });

        await triggerIncrementalSync(USER_ID);

        const finalUpdate = db.__updatesCaptured.at(-1);
        const set = finalUpdate?.set as { status: string; lastSyncAt: Date };
        expect(set.status).toBe("completed");
        expect(set.lastSyncAt.getTime()).toBe(new Date(watchedAt).getTime() - 1000);
    });

    it("sets status to error when the Trakt history fetch fails", async () => {
        const db = createMockDb();
        queueSelect(db, syncStateTable, []);
        queueUpdate(db, syncStateTable, [{ id: 1 }]);
        dbMockState.db = db;

        traktMockState.client = createMockTrakt({
            getHistory: vi.fn().mockRejectedValue(new Error("trakt down")),
        });

        await expect(triggerIncrementalSync(USER_ID)).resolves.toBeUndefined();

        const finalUpdate = db.__updatesCaptured.at(-1);
        expect(finalUpdate?.set).toMatchObject({ status: "error", error: "trakt down" });
    });
});

describe("incremental history identity gate", () => {
    const watchedAt = "2026-01-01T00:00:00.000Z";
    const cursor = new Date("2025-12-01T00:00:00.000Z");
    const movieEntry = (id = 900, time = watchedAt) => ({
        id,
        watched_at: time,
        action: "watch",
        type: "movie",
        movie: { title: "Test Movie", year: 2020, ids: { trakt: 300, tmdb: 100 } },
    });

    function prepare(rows: Row[][], entries = [movieEntry()]) {
        const db = createMockDb();
        queueSelect(db, syncStateTable, [{ userId: USER_ID, lastSyncAt: cursor }]);
        queueUpdate(db, syncStateTable, [{ id: 1 }]);
        queueSelect(db, moviesTable, [{ id: 9 }]);
        for (const result of rows) queueSelect(db, watchHistoryTable, result);
        queueSelect(db, watchHistoryTable, [{ count: 1, lastWatched: new Date(watchedAt) }]);
        db.__insertQueues.set(watchHistoryTable, [[{ id: 901 }], [{ id: 902 }]]);
        queueUpdate(db, watchHistoryTable, [{ id: 50 }]);
        dbMockState.db = db;
        traktMockState.client = createMockTrakt({ getHistory: vi.fn().mockResolvedValue(entries) });
        return db;
    }

    it.each(["manual", "trakt"])(
        "defers a nearby unbound %s row rather than inserting or binding",
        async (source) => {
            const db = prepare([[], [{ id: 42, source }]]);
            await triggerIncrementalSync(USER_ID);

            expect(db.__insertsCaptured.filter((v) => v.table === watchHistoryTable)).toEqual([]);
            expect(db.__updatesCaptured.filter((v) => v.table === watchHistoryTable)).toEqual([]);
            expect(db.__updatesCaptured.at(-1)?.set).toMatchObject({
                status: "error",
                lastSyncAt: new Date(new Date(watchedAt).getTime() - 1000),
                error: expect.stringContaining("history identity"),
            });
        },
    );

    it("updates the same identified play without inserting another history row", async () => {
        const db = prepare([
            [{ id: 50, userId: USER_ID, mediaType: "movie", movieId: 9, episodeId: null }],
        ]);
        await triggerIncrementalSync(USER_ID);

        expect(db.__insertsCaptured.filter((v) => v.table === watchHistoryTable)).toEqual([]);
        expect(db.__updatesCaptured.filter((v) => v.table === watchHistoryTable)).toEqual([
            { table: watchHistoryTable, set: { watchedAt: new Date(watchedAt) } },
        ]);
        expect(db.__updatesCaptured.at(-1)?.set).toMatchObject({ status: "completed" });
    });

    it.each([
        { userId: USER_ID + 1, mediaType: "movie", movieId: 9, episodeId: null },
        { userId: USER_ID, mediaType: "movie", movieId: 10, episodeId: null },
        { userId: USER_ID, mediaType: "episode", movieId: null, episodeId: 9 },
    ])("does not reassign a play owned by another user or media: %j", async (identity) => {
        const db = prepare([[{ id: 50, ...identity }]]);
        await triggerIncrementalSync(USER_ID);
        expect(db.__insertsCaptured.filter((v) => v.table === watchHistoryTable)).toEqual([]);
        expect(db.__updatesCaptured.filter((v) => v.table === watchHistoryTable)).toEqual([]);
        expect(db.__updatesCaptured.at(-1)?.set).toMatchObject({ status: "error" });
    });

    it("keeps two distinct identified plays even when their timestamps are equal", async () => {
        const db = prepare([[], [], [], []], [movieEntry(900), movieEntry(901)]);
        await triggerIncrementalSync(USER_ID);
        const writes = db.__insertsCaptured.filter((v) => v.table === watchHistoryTable);
        expect(writes.map((v) => (v.values as Row).traktPlayId)).toEqual(["900", "901"]);
        expect(db.__updatesCaptured.at(-1)?.set).toMatchObject({ status: "completed" });
    });

    it("rejects an invalid watch time without writing or advancing the cursor", async () => {
        const db = prepare([], [movieEntry(900, "invalid-time")]);
        await triggerIncrementalSync(USER_ID);
        expect(db.__insertsCaptured.filter((v) => v.table === watchHistoryTable)).toEqual([]);
        expect(db.__updatesCaptured.at(-1)?.set).toMatchObject({
            status: "error",
            lastSyncAt: cursor,
        });
    });

    it.each([cursor, null])(
        "retains the old cursor when invalid and valid failed dates are mixed: %j",
        async (previousCursor) => {
            const db = prepare(
                [],
                [movieEntry(900, "invalid-time"), movieEntry(901, "2026-01-02T00:00:00Z")],
            );
            db.__selectQueues.set(syncStateTable, [
                [{ userId: USER_ID, lastSyncAt: previousCursor }],
            ]);
            await triggerIncrementalSync(USER_ID);
            expect(db.__insertsCaptured.filter((v) => v.table === watchHistoryTable)).toEqual([]);
            expect(db.__updatesCaptured.at(-1)?.set).toMatchObject({
                status: "error",
                lastSyncAt: previousCursor,
            });
        },
    );
});
