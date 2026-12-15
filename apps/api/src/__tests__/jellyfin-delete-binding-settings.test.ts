import { Hono } from "hono";
import { PgDialect } from "drizzle-orm/pg-core";
import { userSettings } from "@trakt-dashboard/db";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { jellyfinDeleteBindingRevision } from "../lib/jellyfin-delete-binding.js";

const io = vi.hoisted(() => ({
    db: vi.fn(),
    schedule: vi.fn(),
    encrypt: vi.fn((value: string) => `encrypted:${value}`),
    decrypt: vi.fn(() => "decrypted-fixture-key"),
    jellyfinFetch: vi.fn(),
}));
vi.mock("@trakt-dashboard/db", async () => ({
    ...(await vi.importActual("@trakt-dashboard/db")),
    getDb: io.db,
}));
vi.mock("../jobs/scheduler.js", () => ({ registerUserSyncJob: io.schedule }));
vi.mock("../lib/encrypt.js", () => ({ encryptToken: io.encrypt, decryptToken: io.decrypt }));
vi.mock("../lib/secret.js", () => ({ resolveApiSecret: () => "fixture-hmac-secret" }));
vi.mock("../services/jellyfin.js", () => ({ jellyfinFetch: io.jellyfinFetch }));
import { settingsRoutes } from "../routes/settings.js";

const A = "11111111222233334444555555555555";
const B = "aaaaaaaa222233334444555555555555";
let failures: string[];
type Row = {
    displayLanguage: string;
    syncIntervalMinutes: number;
    httpProxy: string | null;
    jellyfinUrl: string | null;
    jellyfinApiKey: string | null;
    jellyfinAutoDeleteLibraryIds: string | null;
    jellyfinAutoDeleteUserId: string | null;
    jellyfinAutoDeleteEnabled: boolean;
    notificationEventTypes: string | null;
};
function fixture(initial: Partial<Row> = {}, exists = true) {
    const row: Row = {
        displayLanguage: "zh-CN",
        syncIntervalMinutes: 60,
        httpProxy: null,
        jellyfinUrl: "https://synthetic.invalid",
        jellyfinApiKey: "encrypted:old-key",
        jellyfinAutoDeleteLibraryIds: '["lib1"]',
        jellyfinAutoDeleteUserId: A,
        jellyfinAutoDeleteEnabled: true,
        notificationEventTypes: null,
        ...initial,
    };
    const state = {
        row: exists ? row : (undefined as Row | undefined),
        fullReadFails: false,
        saveConflict: false,
        writes: [] as Record<string, unknown>[],
        conflictPredicate: undefined as unknown,
        usedConflictDoNothing: false,
    };
    const dialect = new PgDialect();
    const db = {
        select(selection?: Record<string, unknown>) {
            let table: unknown;
            return {
                from(value: unknown) {
                    table = value;
                    return this;
                },
                where(predicate: unknown) {
                    try {
                        expect(table).toBe(userSettings);
                        const sql = dialect.sqlToQuery(
                            predicate as Parameters<PgDialect["sqlToQuery"]>[0],
                        );
                        expect(sql.sql).toContain('"user_id"');
                        expect(sql.params).toContain(1);
                    } catch (error) {
                        failures.push(String(error));
                        throw error;
                    }
                    if (
                        state.fullReadFails &&
                        (!selection || "jellyfinAutoDeleteUserId" in selection)
                    )
                        return Promise.reject(new Error("synthetic unavailable settings"));
                    if (!state.row) return Promise.resolve([]);
                    if (selection && !("jellyfinAutoDeleteUserId" in selection))
                        return Promise.resolve([
                            {
                                displayLanguage: row.displayLanguage,
                                syncIntervalMinutes: row.syncIntervalMinutes,
                                httpProxy: row.httpProxy,
                            },
                        ]);
                    return Promise.resolve([structuredClone(state.row)]);
                },
            };
        },
        insert(table: unknown) {
            expect(table).toBe(userSettings);
            return {
                values(value: Record<string, unknown>) {
                    const finish = () => {
                        if (state.saveConflict) return Promise.resolve([]);
                        state.writes.push(structuredClone(value));
                        state.row = value as unknown as Row;
                        return Promise.resolve([{ userId: 1 }]);
                    };
                    return {
                        onConflictDoUpdate(config: { setWhere?: unknown }) {
                            state.conflictPredicate = config.setWhere;
                            return {
                                returning: finish,
                                then: (resolve: (value: unknown) => void) => finish().then(resolve),
                            };
                        },
                        onConflictDoNothing() {
                            state.usedConflictDoNothing = true;
                            return { returning: finish };
                        },
                    };
                },
            };
        },
    };
    io.db.mockReturnValue(db);
    const app = new Hono<{ Variables: { userId: number } }>();
    app.use("*", async (c, next) => {
        c.set("userId", 1);
        await next();
    });
    app.route("/settings", settingsRoutes);
    const revision = () =>
        jellyfinDeleteBindingRevision(
            1,
            row.jellyfinUrl,
            row.jellyfinApiKey,
            row.jellyfinAutoDeleteUserId,
            row.jellyfinAutoDeleteEnabled,
            row.jellyfinAutoDeleteLibraryIds,
            "fixture-hmac-secret",
        );
    const put = (body: Record<string, unknown>) =>
        app.request("/settings", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
    return { state, row, app, revision, put, dialect };
}
beforeEach(() => {
    failures = [];
    io.db.mockReset();
    io.schedule.mockReset().mockResolvedValue(undefined);
    io.encrypt.mockClear();
    io.jellyfinFetch.mockReset().mockResolvedValue({ ok: true });
    vi.stubGlobal(
        "fetch",
        vi.fn(() => {
            failures.push("network");
            throw new Error("network forbidden");
        }),
    );
});
afterEach(() => {
    try {
        expect(failures).toEqual([]);
        expect(fetch).not.toHaveBeenCalled();
    } finally {
        vi.unstubAllGlobals();
    }
});

describe("deletion binding settings contract", () => {
    it("reads canonical binding and opaque revision without exposing ciphertext", async () => {
        const f = fixture();
        const response = await f.app.request("/settings");
        const body = (await response.json()) as { data: Record<string, unknown> };
        expect(body.data).toMatchObject({
            userId: 1,
            jellyfinApiKey: "***",
            jellyfinAutoDeleteUserId: A,
            jellyfinAutoDeleteBindingAvailable: true,
            jellyfinAutoDeleteBindingRevision: f.revision(),
        });
        expect(JSON.stringify(body)).not.toContain("encrypted:old-key");
    });
    it("exposes unavailable binding instead of pretending an unmigrated row is ready", async () => {
        const f = fixture();
        f.state.fullReadFails = true;
        const body = (await (await f.app.request("/settings")).json()) as {
            data: Record<string, unknown>;
        };
        expect(body.data).toMatchObject({
            jellyfinAutoDeleteUserId: null,
            jellyfinAutoDeleteBindingAvailable: false,
            jellyfinAutoDeleteBindingRevision: null,
        });
    });
    it("normalizes a selected GUID and disables by default when changing accounts", async () => {
        const f = fixture();
        const response = await f.put({
            jellyfinAutoDeleteUserId: "AAAAAAAA-2222-3333-4444-555555555555",
            jellyfinAutoDeleteBindingRevision: f.revision(),
        });
        expect(response.status).toBe(200);
        expect(f.state.writes[0]).toMatchObject({
            userId: 1,
            jellyfinAutoDeleteUserId: B,
            jellyfinAutoDeleteEnabled: false,
        });
        const guard = f.dialect.sqlToQuery(
            f.state.conflictPredicate as Parameters<PgDialect["sqlToQuery"]>[0],
        );
        for (const column of [
            "jellyfin_url",
            "jellyfin_api_key",
            "jellyfin_auto_delete_user_id",
            "jellyfin_auto_delete_library_ids",
            "jellyfin_auto_delete_enabled",
        ])
            expect(guard.sql).toContain(column);
    });
    it("can explicitly enable a newly selected account only with a current selector revision", async () => {
        const f = fixture({ jellyfinAutoDeleteUserId: null, jellyfinAutoDeleteEnabled: false });
        const response = await f.put({
            jellyfinAutoDeleteUserId: A,
            jellyfinAutoDeleteBindingRevision: f.revision(),
            jellyfinAutoDeleteEnabled: true,
        });
        expect(response.status).toBe(200);
        expect(f.state.writes[0]).toMatchObject({
            jellyfinAutoDeleteUserId: A,
            jellyfinAutoDeleteEnabled: true,
        });
    });
    it.each([undefined, null, "0".repeat(64)])(
        "refuses missing or stale selector revision at case %#",
        async (revision) => {
            const f = fixture();
            const response = await f.put({
                jellyfinAutoDeleteUserId: B,
                jellyfinAutoDeleteBindingRevision: revision,
            });
            expect(response.status).toBe(409);
            expect(f.state.writes).toEqual([]);
        },
    );
    it("invalidates a selector fetched before a same-URL key rotation", async () => {
        const f = fixture();
        const oldRevision = f.revision();
        f.state.row!.jellyfinApiKey = "encrypted:replacement";
        const response = await f.put({
            jellyfinAutoDeleteUserId: B,
            jellyfinAutoDeleteBindingRevision: oldRevision,
        });
        expect(response.status).toBe(409);
        expect(f.state.writes).toEqual([]);
    });
    it.each([
        ["disabled", { jellyfinAutoDeleteEnabled: false }],
        ["library scope changed", { jellyfinAutoDeleteLibraryIds: '["lib2"]' }],
    ])("rejects stale enabling intent after another client %s", async (_label, change) => {
        const f = fixture();
        const oldRevision = f.revision();
        Object.assign(f.state.row!, change);
        const response = await f.put({
            jellyfinAutoDeleteUserId: A,
            jellyfinAutoDeleteEnabled: true,
            jellyfinAutoDeleteLibraryIds: ["lib1"],
            jellyfinAutoDeleteBindingRevision: oldRevision,
        });
        expect(response.status).toBe(409);
        expect(f.state.writes).toEqual([]);
        expect(io.schedule).not.toHaveBeenCalled();
    });
    it.each([
        { jellyfinUrl: "https://new.invalid" },
        { jellyfinApiKey: "replacement" },
        { jellyfinApiKey: null },
    ])("clears binding and disables when replacing the connection: %j", async (change) => {
        const f = fixture();
        const response = await f.put({
            ...change,
            jellyfinAutoDeleteUserId: B,
            jellyfinAutoDeleteBindingRevision: f.revision(),
            jellyfinAutoDeleteEnabled: true,
        });
        expect(response.status).toBe(200);
        expect(f.state.writes[0]).toMatchObject({
            jellyfinAutoDeleteUserId: null,
            jellyfinAutoDeleteEnabled: false,
        });
    });
    it("retains the binding for an unchanged masked key and ordinary settings", async () => {
        const f = fixture();
        expect((await f.put({ jellyfinApiKey: "***", displayLanguage: "en-US" })).status).toBe(200);
        expect(f.state.writes[0]).toMatchObject({
            jellyfinAutoDeleteUserId: A,
            jellyfinAutoDeleteEnabled: true,
            jellyfinApiKey: "encrypted:old-key",
        });
        expect(io.encrypt).not.toHaveBeenCalled();
    });
    it("does not bypass stale scope protection by omitting the account and enabled fields", async () => {
        const f = fixture();
        const oldRevision = f.revision();
        f.state.row!.jellyfinAutoDeleteLibraryIds = '["lib2"]';
        const response = await f.put({
            jellyfinAutoDeleteLibraryIds: ["lib1"],
            jellyfinAutoDeleteBindingRevision: oldRevision,
        });
        expect(response.status).toBe(409);
        expect(f.state.writes).toEqual([]);
    });
    it("accepts an explicit library change with the current deletion revision", async () => {
        const f = fixture();
        const response = await f.put({
            jellyfinAutoDeleteLibraryIds: ["lib2"],
            jellyfinAutoDeleteBindingRevision: f.revision(),
        });
        expect(response.status).toBe(200);
        expect(f.state.writes[0]).toMatchObject({
            jellyfinAutoDeleteUserId: A,
            jellyfinAutoDeleteEnabled: true,
            jellyfinAutoDeleteLibraryIds: '["lib2"]',
        });
    });
    it("clearing binding cannot leave enabled true", async () => {
        const f = fixture();
        expect(
            (await f.put({ jellyfinAutoDeleteUserId: null, jellyfinAutoDeleteEnabled: true }))
                .status,
        ).toBe(200);
        expect(f.state.writes[0]).toMatchObject({
            jellyfinAutoDeleteUserId: null,
            jellyfinAutoDeleteEnabled: false,
        });
    });
    it.each(["admin", "0".repeat(32), "id/other", 1, {}])(
        "rejects malformed binding before DB access at case %#",
        async (value) => {
            const f = fixture();
            expect((await f.put({ jellyfinAutoDeleteUserId: value })).status).toBe(400);
            expect(io.db).not.toHaveBeenCalled();
        },
    );
    it("does not silently ignore a binding write when the complete settings read failed", async () => {
        const f = fixture();
        f.state.fullReadFails = true;
        expect((await f.put({ jellyfinAutoDeleteUserId: A })).status).toBe(503);
        expect(f.state.writes).toEqual([]);
    });
    it("rejects an update conflict before scheduling any job", async () => {
        const f = fixture();
        f.state.saveConflict = true;
        expect(
            (
                await f.put({
                    syncIntervalMinutes: 90,
                    jellyfinAutoDeleteUserId: B,
                    jellyfinAutoDeleteBindingRevision: f.revision(),
                })
            ).status,
        ).toBe(409);
        expect(f.state.writes).toEqual([]);
        expect(io.schedule).not.toHaveBeenCalled();
    });
    it("does not overwrite a concurrently created settings row", async () => {
        const f = fixture({}, false);
        f.state.saveConflict = true;
        expect((await f.put({ displayLanguage: "en-US" })).status).toBe(409);
        expect(f.state.usedConflictDoNothing).toBe(true);
        expect(f.state.writes).toEqual([]);
    });
    it("rejects a binding whose GUID is absent from the configured server", async () => {
        const f = fixture();
        io.jellyfinFetch.mockResolvedValue({ ok: false, status: 404 });
        const response = await f.put({
            jellyfinAutoDeleteUserId: B,
            jellyfinAutoDeleteBindingRevision: f.revision(),
        });
        expect(response.status).toBe(400);
        const body = (await response.json()) as { error: string };
        expect(body.error).toContain("not found");
        expect(f.state.writes).toEqual([]);
        expect(io.schedule).not.toHaveBeenCalled();
        expect(globalThis.fetch).not.toHaveBeenCalled();
    });
    it("refuses to save a binding when the server cannot be reached", async () => {
        const f = fixture();
        io.jellyfinFetch.mockRejectedValue(new Error("synthetic unreachable"));
        const response = await f.put({
            jellyfinAutoDeleteUserId: B,
            jellyfinAutoDeleteBindingRevision: f.revision(),
        });
        expect(response.status).toBe(502);
        expect(f.state.writes).toEqual([]);
        expect(io.schedule).not.toHaveBeenCalled();
    });
    it("verifies the bound account only for revision-gated writes, not ordinary saves", async () => {
        const f = fixture();
        io.jellyfinFetch.mockClear();
        await f.put({ displayLanguage: "en-US" });
        expect(io.jellyfinFetch).not.toHaveBeenCalled();
        io.jellyfinFetch.mockClear();
        await f.put({
            jellyfinAutoDeleteLibraryIds: ["lib-x"],
            jellyfinAutoDeleteBindingRevision: f.revision(),
        });
        expect(io.jellyfinFetch).toHaveBeenCalledTimes(1);
    });
});

describe("opaque binding revision", () => {
    it("changes with owner, connection, bound account, enabled state or libraries, but reveals none", () => {
        const make = (
            uid = 1,
            url = "https://synthetic.invalid",
            key = "cipher",
            bound = A,
            enabled = true,
            libraries = '["lib1"]',
        ) =>
            jellyfinDeleteBindingRevision(
                uid,
                url,
                key,
                bound,
                enabled,
                libraries,
                "synthetic-secret",
            );
        const original = make();
        expect(original).toMatch(/^[0-9a-f]{64}$/);
        for (const revision of [
            make(2),
            make(1, "https://other.invalid"),
            make(1, undefined, "other"),
            make(1, undefined, undefined, B),
            make(1, undefined, undefined, undefined, false),
            make(1, undefined, undefined, undefined, undefined, '["lib2"]'),
        ])
            expect(revision).not.toBe(original);
        expect(
            jellyfinDeleteBindingRevision(1, null, null, null, false, null, "synthetic-secret"),
        ).toBeNull();
    });
});
