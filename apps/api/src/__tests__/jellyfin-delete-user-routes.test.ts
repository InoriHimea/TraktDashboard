import { Hono } from "hono";
import { PgDialect } from "drizzle-orm/pg-core";
import { userSettings } from "@trakt-dashboard/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jellyfinDeleteBindingRevision } from "../lib/jellyfin-delete-binding.js";

const io = vi.hoisted(() => ({ getDb: vi.fn(), users: vi.fn() }));
vi.mock("@trakt-dashboard/db", async () => ({
    ...(await vi.importActual("@trakt-dashboard/db")),
    getDb: io.getDb,
}));
vi.mock("../services/jellyfin-delete-user.js", () => ({
    fetchJellyfinDeleteUsers: io.users,
    assertJellyfinDeletionPlayed: vi.fn(() => {
        throw new Error("Unexpected deletion preflight");
    }),
}));
vi.mock("../lib/encrypt.js", () => ({ decryptToken: (value: string) => `decoded:${value}` }));
vi.mock("../lib/secret.js", () => ({ resolveApiSecret: () => "synthetic-secret" }));
import { jellyfinRoutes } from "../routes/jellyfin.js";

const USER = "11111111222233334444555555555555";
const choices = [{ id: USER, name: "Synthetic user", disabled: false }];
let failures: string[];
function fixture() {
    const state = {
        row: {
            url: "https://synthetic.invalid",
            key: "cipher",
            boundUserId: USER,
            enabled: true,
            libraryIds: '["lib1"]',
        } as
            | {
                  url: string;
                  key: string;
                  boundUserId: string | null;
                  enabled: boolean;
                  libraryIds: string | null;
              }
            | undefined,
        readFails: false,
    };
    const dialect = new PgDialect();
    const db = {
        select: () => ({
            from(table: unknown) {
                return {
                    where(predicate: unknown) {
                        try {
                            expect(table).toBe(userSettings);
                            const query = dialect.sqlToQuery(
                                predicate as Parameters<PgDialect["sqlToQuery"]>[0],
                            );
                            expect(query.sql).toContain('"user_id"');
                            expect(query.params).toEqual([1]);
                        } catch (error) {
                            failures.push(String(error));
                            throw error;
                        }
                        if (state.readFails) return Promise.reject(new Error("private DB details"));
                        return Promise.resolve(state.row ? [structuredClone(state.row)] : []);
                    },
                };
            },
        }),
    };
    io.getDb.mockReturnValue(db);
    const app = new Hono<{ Variables: { userId: number } }>();
    app.use("*", async (c, next) => {
        c.set("userId", 1);
        await next();
    });
    app.route("/jellyfin", jellyfinRoutes);
    return { state, app };
}
beforeEach(() => {
    failures = [];
    io.getDb.mockReset();
    io.users.mockReset().mockResolvedValue(choices);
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

describe("deletion user picker route", () => {
    it("uses the authenticated owner's stored connection and only exposes an opaque revision", async () => {
        const f = fixture();
        const response = await f.app.request("/jellyfin/delete-users");
        expect(response.status).toBe(200);
        expect(io.users).toHaveBeenCalledWith({
            url: "https://synthetic.invalid",
            apiKey: "decoded:cipher",
        });
        await expect(response.json()).resolves.toEqual({
            data: choices,
            bindingRevision: jellyfinDeleteBindingRevision(
                1,
                "https://synthetic.invalid",
                "cipher",
                USER,
                true,
                '["lib1"]',
                "synthetic-secret",
            ),
        });
    });
    it("ties a delayed list to the exact connection it queried, not a newer connection", async () => {
        const f = fixture();
        io.users.mockImplementation(async () => {
            f.state.row!.key = "replacement";
            return choices;
        });
        const response = await f.app.request("/jellyfin/delete-users");
        await expect(response.json()).resolves.toEqual({
            data: choices,
            bindingRevision: jellyfinDeleteBindingRevision(
                1,
                "https://synthetic.invalid",
                "cipher",
                USER,
                true,
                '["lib1"]',
                "synthetic-secret",
            ),
        });
    });
    it("does not discover accounts when no saved connection exists", async () => {
        const f = fixture();
        f.state.row = undefined;
        expect((await f.app.request("/jellyfin/delete-users")).status).toBe(503);
        expect(io.users).not.toHaveBeenCalled();
    });
    it("redacts database failures without trying a fallback connection", async () => {
        const f = fixture();
        f.state.readFails = true;
        const response = await f.app.request("/jellyfin/delete-users");
        expect(response.status).toBe(502);
        expect(await response.text()).not.toContain("private DB details");
        expect(io.users).not.toHaveBeenCalled();
    });
    it("redacts provider errors rather than returning raw account or credential data", async () => {
        const f = fixture();
        io.users.mockRejectedValue(new Error("secret-name secret-key"));
        const response = await f.app.request("/jellyfin/delete-users");
        expect(response.status).toBe(502);
        expect(await response.text()).not.toContain("secret-key");
    });
});
