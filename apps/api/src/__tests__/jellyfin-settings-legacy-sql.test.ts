import { Hono } from "hono";
import { userSettings } from "@trakt-dashboard/db";
import { type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
    db: vi.fn(),
    schedule: vi.fn(),
    fetch: vi.fn(() => {
        throw new Error("External HTTP is forbidden in the legacy SQL regression");
    }),
}));
vi.mock("@trakt-dashboard/db", async () => ({
    ...(await vi.importActual("@trakt-dashboard/db")),
    getDb: io.db,
}));
vi.mock("../jobs/scheduler.js", () => ({ registerUserSyncJob: io.schedule }));
vi.mock("../lib/secret.js", () => ({ resolveApiSecret: () => "fixture-hmac-secret" }));
import { settingsRoutes } from "../routes/settings.js";

type LegacyRow = {
    displayLanguage: string;
    syncIntervalMinutes: number;
    httpProxy: string | null;
    jellyfinAutoDeleteEnabled: boolean;
    backupSentinel: string;
};
type CompiledQuery = { sql: string; params: unknown[] };
const columns = [
    "user_id",
    "display_language",
    "sync_interval_minutes",
    "http_proxy",
    "updated_at",
];

function fixture(exists = true) {
    const state = {
        row: exists
            ? ({
                  displayLanguage: "zh-CN",
                  syncIntervalMinutes: 60,
                  httpProxy: "https://synthetic.invalid",
                  jellyfinAutoDeleteEnabled: true,
                  backupSentinel: "SYNTHETIC_PRESERVED_BACKUP_FIELD",
              } as LegacyRow)
            : undefined,
        failWrite: false,
        queries: [] as CompiledQuery[],
        events: [] as string[],
        errors: [] as Error[],
        successfulWrites: 0,
    };
    const dialect = new PgDialect();
    const compiler = drizzle.mock();
    async function write(query: CompiledQuery) {
        state.queries.push(query);
        state.events.push("write-attempt");
        if (state.failWrite) throw new Error("SYNTHETIC_WRITE_FAILED");
        const match = /insert\s+into\s+"user_settings"\s*\(([^)]+)\)/i.exec(query.sql);
        expect(match).not.toBeNull();
        const actualColumns = [...match![1].matchAll(/"(\w+)"/g)].map((entry) => entry[1]);
        // A deliberately small legacy I/O fixture. Real Drizzle compiles the SQL;
        // this is not a PostgreSQL parser, transaction engine or native DB test.
        if (actualColumns.includes("jellyfin_auto_delete_user_id")) {
            throw Object.assign(new Error("SYNTHETIC_MISSING_BINDING_COLUMN"), { code: "42703" });
        }
        expect(actualColumns).toEqual(columns);
        expect(query.params).toHaveLength(5);
        expect(query.params[0]).toBe(1);
        expect(query.params[4]).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
        expect(query.sql).toMatch(/on conflict\s*\("user_id"\)\s*do update set/i);
        const update = query.sql.split(/do update set/i)[1];
        expect(update).not.toMatch(/jellyfin|backup/i);
        for (const name of columns.slice(1)) expect(update).toContain(`excluded."${name}"`);
        state.row = {
            jellyfinAutoDeleteEnabled: false,
            backupSentinel: "SYNTHETIC_PRESERVED_BACKUP_FIELD",
            ...state.row,
            displayLanguage: query.params[1] as string,
            syncIntervalMinutes: query.params[2] as number,
            httpProxy: query.params[3] as string | null,
        };
        state.successfulWrites += 1;
        state.events.push("write-committed-in-fixture");
        return [];
    }
    const db = {
        select(selection?: Record<string, unknown>) {
            return {
                from(table: unknown) {
                    expect(table).toBe(userSettings);
                    return {
                        where(predicate: SQL) {
                            const query = dialect.sqlToQuery(predicate);
                            expect(query.params).toEqual([1]);
                            if (!selection || "jellyfinAutoDeleteUserId" in selection) {
                                return Promise.reject(
                                    Object.assign(new Error("SYNTHETIC_MISSING_BINDING_COLUMN"), {
                                        code: "42703",
                                    }),
                                );
                            }
                            expect(Object.keys(selection).sort()).toEqual([
                                "displayLanguage",
                                "httpProxy",
                                "syncIntervalMinutes",
                            ]);
                            return Promise.resolve(
                                state.row
                                    ? [
                                          {
                                              displayLanguage: state.row.displayLanguage,
                                              syncIntervalMinutes: state.row.syncIntervalMinutes,
                                              httpProxy: state.row.httpProxy,
                                          },
                                      ]
                                    : [],
                            );
                        },
                    };
                },
            };
        },
        insert(table: typeof userSettings) {
            expect(table).toBe(userSettings);
            return {
                values(value: typeof userSettings.$inferInsert) {
                    const insert = compiler.insert(table).values(value);
                    return {
                        onConflictDoUpdate(
                            config: Parameters<typeof insert.onConflictDoUpdate>[0],
                        ) {
                            const statement = insert.onConflictDoUpdate(config);
                            return {
                                then(
                                    resolve: (result: unknown[]) => unknown,
                                    reject: (error: unknown) => unknown,
                                ) {
                                    return write(statement.toSQL()).then(resolve, reject);
                                },
                            };
                        },
                    };
                },
            };
        },
        execute(query: SQL) {
            return write(dialect.sqlToQuery(query));
        },
    };
    io.db.mockReturnValue(db);
    io.schedule.mockImplementation(async () => {
        state.events.push("schedule-mock");
    });
    const app = new Hono<{ Variables: { userId: number } }>();
    app.use("*", async (c, next) => {
        c.set("userId", 1);
        await next();
    });
    app.onError((error) => {
        state.errors.push(error);
        return new Response("Synthetic legacy write failed", { status: 500 });
    });
    app.route("/settings", settingsRoutes);
    const put = (body: Record<string, unknown>) =>
        app.request("/settings", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
    return { state, app, put };
}

beforeEach(() => {
    io.db.mockReset();
    io.schedule.mockReset();
    io.fetch.mockClear();
    vi.stubGlobal("fetch", io.fetch);
});
afterEach(() => {
    expect(io.fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
});

describe("legacy settings route with real SQL compilation and synthetic I/O", () => {
    it("reports unavailable binding on the legacy GET without writing", async () => {
        const f = fixture();
        const response = await f.app.request("/settings");
        expect(response.status).toBe(200);
        expect(((await response.json()) as { data: unknown }).data).toMatchObject({
            jellyfinAutoDeleteBindingAvailable: false,
            jellyfinAutoDeleteUserId: null,
        });
        expect(f.state.queries).toEqual([]);
        expect(io.schedule).not.toHaveBeenCalled();
    });
    it("saves generic settings without naming absent columns or changing other settings", async () => {
        const f = fixture();
        const before = structuredClone(f.state.row);
        expect((await f.put({ displayLanguage: "en-US" })).status).toBe(200);
        expect(f.state.row).toEqual({ ...before, displayLanguage: "en-US" });
        expect(f.state.successfulWrites).toBe(1);
        expect(io.schedule).not.toHaveBeenCalled();
    });
    it("creates missing generic settings through the same explicit legacy columns", async () => {
        const f = fixture(false);
        const response = await f.put({ displayLanguage: "en-US" });
        expect(response.status).toBe(200);
        expect(((await response.json()) as { data: unknown }).data).toMatchObject({
            jellyfinAutoDeleteBindingAvailable: false,
            jellyfinAutoDeleteEnabled: false,
        });
        expect(f.state.row).toMatchObject({
            displayLanguage: "en-US",
            syncIntervalMinutes: 60,
            httpProxy: null,
        });
        expect(f.state.successfulWrites).toBe(1);
        expect(io.schedule).not.toHaveBeenCalled();
    });
    it("schedules an interval change only after the synthetic write completes", async () => {
        const f = fixture();
        expect((await f.put({ syncIntervalMinutes: 91 })).status).toBe(200);
        expect(f.state.row?.syncIntervalMinutes).toBe(91);
        expect(f.state.events).toEqual([
            "write-attempt",
            "write-committed-in-fixture",
            "schedule-mock",
        ]);
        expect(io.schedule).toHaveBeenCalledExactlyOnceWith(1);
    });
    it("does not reschedule an unchanged interval", async () => {
        const f = fixture();
        expect((await f.put({ syncIntervalMinutes: 60 })).status).toBe(200);
        expect(io.schedule).not.toHaveBeenCalled();
    });
    it.each([null, ""])("normalizes an explicit empty proxy at case %#", async (value) => {
        const f = fixture();
        expect((await f.put({ httpProxy: value })).status).toBe(200);
        expect(f.state.row?.httpProxy).toBeNull();
    });
    it("keeps user values bound as parameters rather than SQL text", async () => {
        const f = fixture();
        const language = "x');--";
        expect((await f.put({ displayLanguage: language })).status).toBe(200);
        expect(f.state.queries[0].sql).not.toContain(language);
        expect(f.state.queries[0].params).toContain(language);
        expect(f.state.row?.displayLanguage).toBe(language);
    });
    it("does not claim a save or schedule a job after a write failure", async () => {
        const f = fixture();
        f.state.failWrite = true;
        const before = structuredClone(f.state.row);
        expect((await f.put({ syncIntervalMinutes: 91 })).status).toBe(500);
        expect(f.state.row).toEqual(before);
        expect(f.state.successfulWrites).toBe(0);
        expect(f.state.errors[0].message).toBe("SYNTHETIC_WRITE_FAILED");
        expect(io.schedule).not.toHaveBeenCalled();
    });
    it.each([
        { jellyfinUrl: "https://synthetic.invalid" },
        { jellyfinApiKey: "SYNTHETIC_NOT_A_CREDENTIAL" },
        { jellyfinAutoDeleteLibraryIds: ["lib1"] },
        { jellyfinAutoDeleteUserId: "11111111222233334444555555555555" },
        { jellyfinAutoDeleteEnabled: false },
    ])("still refuses unmigrated Jellyfin writes at case %#", async (body) => {
        const f = fixture();
        const before = structuredClone(f.state.row);
        expect((await f.put({ displayLanguage: "en-US", ...body })).status).toBe(503);
        expect(f.state.row).toEqual(before);
        expect(f.state.queries).toEqual([]);
        expect(io.schedule).not.toHaveBeenCalled();
    });
    it.each([{ syncIntervalMinutes: 0 }, { httpProxy: "not-a-url" }])(
        "validates generic input before DB access at case %#",
        async (body) => {
            const f = fixture();
            expect((await f.put(body)).status).toBe(400);
            expect(io.db).not.toHaveBeenCalled();
            expect(f.state.queries).toEqual([]);
        },
    );
});
