import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { getTableName, type Table } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@trakt-dashboard/db", async () => ({
    ...(await vi.importActual<typeof import("@trakt-dashboard/db")>("@trakt-dashboard/db")),
    getDb: () => state.db,
}));
vi.mock("../lib/encrypt.js", () => ({
    encryptToken: () => {
        throw new Error("preview must not encrypt");
    },
    decryptToken: () => {
        throw new Error("preview must not decrypt");
    },
}));
const { previewRssLifecycle } = await import("../services/rss-lifecycle.js");
const client = postgres("postgres://fixture:fixture@127.0.0.1:1/rss_preview_fixture", { max: 1 });
const sqlDb = drizzle(client);
const before = (days: number) => new Date(Date.now() - days * 86_400_000);
const binding = {
    tmdbId: 42,
    season: 2,
    title: "合成作品",
    aliases: [],
    confirmSingleSeasonFeed: true,
};
function rows(): Array<unknown[] | Error> {
    return [
        [{ binding, bindingIsObject: true }],
        [{ status: "completed", lastSyncAt: before(1), failedShows: [], hasError: false }],
        [
            {
                showId: 4,
                lastSyncedAt: before(1),
                seasonId: 8,
                episodeCount: 2,
                resetAt: null,
                deleteQueued: false,
            },
        ],
        [1, 2].map((number) => ({
            id: number,
            seasonId: 8,
            episodeNumber: number,
            airDate: before(8).toISOString(),
            watchedAt: before(1),
            unknownWatchDate: false,
        })),
        [],
    ];
}
function mockDb(results: Array<unknown[] | Error>) {
    const calls: Array<{ table: string; fields: string[]; sql: string; params: unknown[] }> = [];
    const write = vi.fn(() => {
        throw new Error("read-only preview attempted a write");
    });
    let index = 0;
    const tx = {
        insert: write,
        update: write,
        delete: write,
        execute: write,
        select: vi.fn((fields: Parameters<typeof sqlDb.select>[0]) => ({
            from(table: Table) {
                // Real Drizzle builds the SQL, but its execution is replaced before await.
                const query = sqlDb.select(fields).from(table);
                Object.defineProperty(query, "then", {
                    value: (
                        resolve: (value: unknown) => unknown,
                        reject: (error: unknown) => unknown,
                    ) => {
                        const querySql = query.toSQL();
                        calls.push({
                            table: getTableName(table),
                            fields: Object.keys(fields ?? {}),
                            ...querySql,
                        });
                        const value = results[index++];
                        return (
                            value instanceof Error ? Promise.reject(value) : Promise.resolve(value)
                        ).then(resolve, reject);
                    },
                });
                return query;
            },
        })),
    };
    const db = {
        transaction: vi.fn(async (action: (value: typeof tx) => unknown, _config: unknown) =>
            action(tx),
        ),
    };
    state.db = db;
    return { db, tx, calls, write };
}
beforeEach(() => {
    vi.stubGlobal(
        "fetch",
        vi.fn(() => {
            throw new Error("preview must not fetch");
        }),
    );
});
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => client.end({ timeout: 0 }));

describe("RSS lifecycle snapshot loader", () => {
    it.each([false, null, undefined])(
        "blocks scalar/missing JSONB object evidence even if the driver decoded an object",
        async (bindingIsObject) => {
            const data = rows();
            data[0] = [{ binding, bindingIsObject }];
            const { calls } = mockDb(data);
            expect(await previewRssLifecycle(7, 12)).toMatchObject({
                decision: "blocked",
                reasons: ["invalid-binding"],
            });
            expect(calls).toHaveLength(1);
        },
    );
    it("uses a repeatable read READ ONLY transaction with only explicit safe SELECT projections", async () => {
        const { db, calls, write } = mockDb(rows());
        const result = await previewRssLifecycle(7, 12);
        expect(result.decision).toBe("pause-candidate");
        expect(result).toMatchObject({
            executionAllowed: false,
            remoteVerified: false,
            freshness: "unverified",
        });
        expect(db.transaction).toHaveBeenCalledWith(expect.any(Function), {
            isolationLevel: "repeatable read",
            accessMode: "read only",
        });
        expect(calls).toHaveLength(5);
        expect(calls.every((call) => call.sql.startsWith("select "))).toBe(true);
        expect(calls.map((call) => call.table)).toEqual([
            "rss_drafts",
            "sync_state",
            "shows",
            "episodes",
            "jellyfin_delete_exclusions",
        ]);
        expect(calls[0].fields).toEqual(["binding", "bindingIsObject"]);
        expect(calls[0].sql).toContain('jsonb_typeof("binding")');
        expect(calls.map((call) => call.sql).join("\n")).not.toMatch(
            /feed_url_cipher|rss_connections|template_snapshot|password|access_token|session_cookie/,
        );
        expect(write).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });
    it("scopes the draft, progress/reset, protections and queue to the authenticated user", async () => {
        const { calls } = mockDb(rows());
        await previewRssLifecycle(7, 12);
        expect(calls[0].sql).toContain('"rss_drafts"."user_id"');
        expect(calls[0].params).toEqual([7, 12, 1]);
        expect(calls[1].params).toEqual([7, 1]);
        expect(calls[1].sql).toContain("jsonb_typeof(\"failed_shows\") is distinct from 'array'");
        expect(calls[2].sql).toContain('max("watch_reset_cursors"."reset_at")');
        expect(calls[2].sql).toContain('"watch_reset_cursors"."user_id"');
        expect(calls[2].sql).toContain('"jellyfin_delete_queue"."user_id"');
        expect(calls[2].params).toEqual([7, 7, 2, 2, 42, 1]);
        expect(calls[3].sql).toContain('"watch_history"."user_id"');
        expect(calls[3].sql).toContain('"watch_history"."media_type"');
        expect(calls[3].params).toEqual([7, "episode", 4, 2, 1001]);
        expect(calls[4].sql).toContain('"jellyfin_delete_exclusions"."season_number" is null');
        expect(calls[4].params).toEqual([7, 4, 2]);
    });
    it("counts each episode once, includes nullable season links, and bounds the catalog read", async () => {
        const { calls } = mockDb(rows());
        await previewRssLifecycle(7, 12);
        expect(calls[3].sql).toContain('max("watch_history"."watched_at")');
        expect(calls[3].sql).toContain('group by "episodes"."id"');
        expect(calls[3].sql).toContain('"episodes"."show_id"');
        expect(calls[3].sql).toContain('"episodes"."season_number"');
        expect(calls[3].sql).not.toContain('"episodes"."season_id" =');
        expect(calls[3].sql).toContain("limit");
        expect(calls[3].params.at(-1)).toBe(1001);
    });
    it("returns the same missing-draft error for absence or a foreign owner's ID", async () => {
        const { calls, write } = mockDb([[]]);
        await expect(previewRssLifecycle(9, 12)).rejects.toMatchObject({ status: 404 });
        expect(calls).toHaveLength(1);
        expect(calls[0].params).toEqual([9, 12, 1]);
        expect(write).not.toHaveBeenCalled();
    });
    it("does not look up anything else for corrupt binding JSON", async () => {
        const { calls } = mockDb([[{ binding: { tmdbId: 42, season: 0 } }]]);
        expect(await previewRssLifecycle(7, 12)).toMatchObject({
            decision: "blocked",
            reasons: ["invalid-binding"],
        });
        expect(calls).toHaveLength(1);
    });
    it("blocks missing sync state without calling a state-creating getter", async () => {
        const data = rows();
        data[1] = [];
        const { write } = mockDb(data);
        expect(await previewRssLifecycle(7, 12)).toMatchObject({
            decision: "blocked",
            reasons: expect.arrayContaining(["sync-unavailable"]),
        });
        expect(write).not.toHaveBeenCalled();
    });
    it("does not look up episodes or protect unrelated shows when the exact TMDB match is missing", async () => {
        const data = rows();
        data[2] = [];
        const { calls } = mockDb(data);
        expect(await previewRssLifecycle(7, 12)).toMatchObject({
            decision: "blocked",
            reasons: expect.arrayContaining(["show-missing"]),
        });
        expect(calls).toHaveLength(3);
    });
    it("does not delete expired protections", async () => {
        const data = rows();
        data[4] = [{ mode: "defer", deferUntil: before(1) }];
        const { write } = mockDb(data);
        expect((await previewRssLifecycle(7, 12)).decision).toBe("pause-candidate");
        expect(write).not.toHaveBeenCalled();
    });
    it("cannot return a previous candidate after a failed database read", async () => {
        mockDb(rows());
        expect((await previewRssLifecycle(7, 12)).decision).toBe("pause-candidate");
        const broken = rows();
        broken[2] = new Error("synthetic database failure");
        mockDb(broken);
        await expect(previewRssLifecycle(7, 12)).rejects.toThrow("synthetic database failure");
    });
});
