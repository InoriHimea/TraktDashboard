import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const dbMockState = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@trakt-dashboard/db", async () => {
    const actual =
        await vi.importActual<typeof import("@trakt-dashboard/db")>("@trakt-dashboard/db");
    return { ...actual, getDb: () => dbMockState.db };
});

const { HistoryIdentityConflictError, upsertIncrementalTraktHistory, recordTraktEpisodeProgress } =
    await import("../services/sync-history.js");

type Row = Record<string, unknown>;
function createMockDb(selects: Row[][] = [], inserted: Row[] = [{ id: 90 }]) {
    const conditions: SQL[] = [];
    const inserts: unknown[] = [];
    const updates: unknown[] = [];
    function builder(rows: Row[]) {
        return {
            from() {
                return this;
            },
            where(condition: SQL) {
                conditions.push(condition);
                return this;
            },
            for() {
                return this;
            },
            values(value: unknown) {
                inserts.push(value);
                return this;
            },
            set(value: unknown) {
                updates.push(value);
                return this;
            },
            onConflictDoNothing() {
                return this;
            },
            returning() {
                return this;
            },
            then<T1 = Row[], T2 = never>(
                ok?: ((rows: Row[]) => T1 | PromiseLike<T1>) | null,
                fail?: ((reason: unknown) => T2 | PromiseLike<T2>) | null,
            ) {
                return Promise.resolve(rows).then(ok, fail);
            },
        };
    }
    return {
        conditions,
        inserts,
        updates,
        select: vi.fn((_fields?: Record<string, unknown>) => builder(selects.shift() ?? [])),
        insert: vi.fn(() => builder(inserted)),
        update: vi.fn(() => builder([])),
        execute: vi.fn().mockResolvedValue([]),
        transaction: vi.fn(async function (
            this: unknown,
            callback: (tx: unknown) => Promise<unknown>,
        ) {
            return callback(this);
        }),
    };
}

const watchedAt = new Date("2026-01-01T00:00:00Z");
const episode = {
    userId: 7,
    mediaType: "episode" as const,
    episodeId: 42,
    watchedAt,
    traktPlayId: "900",
};
const dialect = new PgDialect();
beforeEach(() => {
    dbMockState.db = createMockDb();
});

describe("incremental history transaction", () => {
    it("inserts a new identified viewing with explicit media and source", async () => {
        const db = createMockDb([[], []]);
        dbMockState.db = db;
        await upsertIncrementalTraktHistory(episode);
        expect(db.inserts).toEqual([{ ...episode, movieId: null, source: "trakt" }]);
        expect(db.transaction).toHaveBeenCalledOnce();
        const locks = db.execute.mock.calls.map(([statement]) =>
            dialect.sqlToQuery(statement as SQL),
        );
        expect(locks[0].sql).toContain("lock_timeout");
        expect(locks[1].params).toEqual([7, 42]);
        const guard = dialect.sqlToQuery(db.conditions[1]);
        expect(guard.sql).toContain('"trakt_play_id" is null');
        expect(guard.params).toContain("2025-12-31T23:58:00.000Z");
        expect(guard.params).toContain("2026-01-01T00:02:00.000Z");
    });

    it("uses a separate negative media key for movies", async () => {
        const db = createMockDb([[], []]);
        dbMockState.db = db;
        await upsertIncrementalTraktHistory({
            userId: 7,
            mediaType: "movie",
            movieId: 42,
            watchedAt,
            traktPlayId: "901",
        });
        expect(dialect.sqlToQuery(db.execute.mock.calls[1][0] as SQL).params).toEqual([7, -42]);
        expect(db.inserts[0]).toMatchObject({ episodeId: null, movieId: 42 });
    });

    it("does not bind, update or delete an ambiguous local row", async () => {
        const db = createMockDb([[], [{ id: 1 }, { id: 2 }]]);
        dbMockState.db = db;
        await expect(upsertIncrementalTraktHistory(episode)).rejects.toThrow(
            HistoryIdentityConflictError,
        );
        expect(db.inserts).toEqual([]);
        expect(db.updates).toEqual([]);
    });

    it("only updates the timestamp of an existing identified viewing", async () => {
        const db = createMockDb([
            [{ id: 1, userId: 7, mediaType: "episode", episodeId: 42, movieId: null }],
        ]);
        dbMockState.db = db;
        await upsertIncrementalTraktHistory(episode);
        expect(db.updates).toEqual([{ watchedAt }]);
        expect(db.inserts).toEqual([]);
        expect(db.select).toHaveBeenCalledOnce();
    });

    it("reports a concurrent global play-ID claim rather than overwriting its owner", async () => {
        dbMockState.db = createMockDb([[], []], []);
        await expect(upsertIncrementalTraktHistory(episode)).rejects.toThrow(
            "claimed concurrently",
        );
    });

    it.each([
        { ...episode, userId: 0 },
        { ...episode, episodeId: -1 },
        { ...episode, episodeId: 2_147_483_648 },
        { ...episode, watchedAt: new Date(NaN) },
        { ...episode, traktPlayId: "NaN" },
    ])("rejects invalid input before opening a transaction: %j", async (input) => {
        const db = createMockDb();
        dbMockState.db = db;
        await expect(upsertIncrementalTraktHistory(input)).rejects.toThrow(
            HistoryIdentityConflictError,
        );
        expect(db.transaction).not.toHaveBeenCalled();
    });
});

describe("progress history transaction", () => {
    it.each([
        { isExactTime: true, playId: null },
        { isExactTime: false, playId: "900" },
    ])("keeps an existing exact or identified viewing: %j", async (row) => {
        const db = createMockDb([[row]]);
        dbMockState.db = db;
        await recordTraktEpisodeProgress(7, 42, watchedAt);
        expect(db.inserts).toEqual([]);
        expect(dialect.sqlToQuery(db.execute.mock.calls[1][0] as SQL).params).toEqual([7, 42]);
    });

    it("encodes the exact one-millisecond range with the column encoder", async () => {
        const db = createMockDb();
        dbMockState.db = db;
        await recordTraktEpisodeProgress(7, 42, watchedAt);
        const projection = db.select.mock.calls[0][0] as { isExactTime: SQL };
        // Half-open range of one millisecond, equal to the live hotfix's Date comparison.
        expect(dialect.sqlToQuery(projection.isExactTime).params).toEqual([
            watchedAt.toISOString(),
            new Date(watchedAt.getTime() + 1).toISOString(),
        ]);
    });

    it("does not suppress an independent nearby manual/unbound viewing", async () => {
        const db = createMockDb([[{ isExactTime: false, playId: null }]]);
        dbMockState.db = db;
        await recordTraktEpisodeProgress(7, 42, watchedAt);
        expect(db.inserts).toEqual([
            {
                userId: 7,
                mediaType: "episode",
                episodeId: 42,
                watchedAt,
                source: "trakt",
                traktPlayId: null,
            },
        ]);
    });
});
