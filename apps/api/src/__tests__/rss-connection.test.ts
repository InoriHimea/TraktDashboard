import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/pg-proxy";
import { rssConnections } from "@trakt-dashboard/db";
import { decryptToken } from "../lib/encrypt.js";
import { getRssConnection, rssConnectionSchema, saveRssConnection } from "../services/rss.js";

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@trakt-dashboard/db", async () => ({
    ...(await vi.importActual<typeof import("@trakt-dashboard/db")>("@trakt-dashboard/db")),
    getDb: () => {
        if (!state.db) throw new Error("TEST_DB_NOT_CONFIGURED");
        return state.db;
    },
}));
vi.mock("../services/rss-nas.js", () => ({
    NasRssClient: class {
        constructor() {
            throw new Error("TEST_NAS_FORBIDDEN");
        }
    },
    findExactCreatedTask: () => {
        throw new Error("TEST_NAS_FORBIDDEN");
    },
}));

const origin = "https://nas.test";
const otherOrigin = "https://other-nas.test";
const secret = "synthetic-rss-connection-test-secret-only";
type Row = typeof rssConnections.$inferSelect;
const input = (expectedRevision: number, extra = {}) => ({
    origin,
    expectedRevision,
    allowCreateDisabled: false,
    ...extra,
});
const row = (extra: Partial<Row> = {}): Row => ({
    userId: 1,
    origin,
    readTokenCipher: "old-read",
    sessionCookieCipher: "old-session",
    allowCreateDisabled: false,
    revision: 1,
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...extra,
});

// Execute Drizzle's emitted predicates against synthetic rows, not FIFO success receipts.
// PostgreSQL locking/isolation is covered separately by a fresh-cluster integration run.
function store(initial: Row[] = []) {
    const rows = new Map(initial.map((r) => [r.userId, structuredClone(r)]));
    const queries: string[] = [];
    let reads = 0;
    let readBarrier: (() => Promise<void>) | undefined;
    let afterWrite: (() => void) | undefined;
    const encoded = (r: Row) => [
        r.userId,
        r.origin,
        r.readTokenCipher,
        r.sessionCookieCipher,
        r.allowCreateDisabled,
        r.revision,
        r.updatedAt.toISOString(),
    ];
    const db = drizzle(async (query, params) => {
        queries.push(query);
        expect(query).toContain('"rss_connections"');
        if (query.startsWith("select ")) {
            expect(query).toContain('where "rss_connections"."user_id" = $1');
            reads++;
            const found = rows.get(Number(params[0]));
            const snapshot = found ? encoded(structuredClone(found)) : null;
            await readBarrier?.();
            return { rows: snapshot ? [snapshot] : [] };
        }
        const [
            userId,
            savedOrigin,
            readTokenCipher,
            sessionCookieCipher,
            allowed,
            revision,
            updatedAt,
        ] = params;
        if (query.startsWith("insert ")) {
            expect(query).toContain('on conflict ("user_id") do nothing');
            if (rows.has(Number(userId))) return { rows: [] };
        } else {
            expect(query).toMatch(
                /where \("rss_connections"\."user_id" = \$8 and "rss_connections"\."revision" = \$9\)/,
            );
            const current = rows.get(Number(params[7]));
            if (!current || current.revision !== params[8]) return { rows: [] };
        }
        const saved = row({
            userId: Number(userId),
            origin: String(savedOrigin),
            readTokenCipher: readTokenCipher as string | null,
            sessionCookieCipher: sessionCookieCipher as string | null,
            allowCreateDisabled: Boolean(allowed),
            revision: Number(revision),
            updatedAt: new Date(String(updatedAt)),
        });
        rows.set(saved.userId, saved);
        const result = encoded(saved);
        afterWrite?.();
        return { rows: [result] };
    });
    state.db = db;
    return {
        rows,
        queries,
        get reads() {
            return reads;
        },
        holdReads(count: number) {
            let arrived = 0;
            let release!: () => void;
            const gate = new Promise<void>((resolve) => {
                release = resolve;
            });
            readBarrier = async () => {
                if (++arrived === count) release();
                await gate;
            };
        },
        afterWrite(fn: () => void) {
            afterWrite = fn;
        },
    };
}

beforeEach(() => {
    state.db = null;
    vi.stubEnv("RSS_NAS_ALLOWED_ORIGINS", `${origin},${otherOrigin}`);
    vi.stubEnv("API_SECRET", secret);
    vi.stubGlobal(
        "fetch",
        vi.fn(() => {
            throw new Error("TEST_NETWORK_FORBIDDEN");
        }),
    );
});
afterEach(() => {
    state.db = null;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

describe("RSS connection local revision", () => {
    it.each([undefined, null, -1, 1.5, "1", 2_147_483_647, Number.NaN])(
        "rejects invalid expected revision %s before DB access",
        async (expectedRevision) => {
            expect(rssConnectionSchema.safeParse({ ...input(0), expectedRevision }).success).toBe(
                false,
            );
            await expect(
                saveRssConnection(1, { ...input(0), expectedRevision } as never),
            ).rejects.toThrow();
        },
    );
    it.each(["revision", "connectionNamespace", "connectionGeneration"])(
        "rejects caller-supplied %s",
        (key) => {
            expect(rssConnectionSchema.safeParse({ ...input(0), [key]: 1 }).success).toBe(false);
        },
    );
    it("reports absent configuration at revision zero and creates revision one", async () => {
        const s = store();
        expect(await getRssConnection(1)).toEqual({
            origin: null,
            hasReadToken: false,
            hasSessionCookie: false,
            allowCreateDisabled: false,
            revision: 0,
        });
        expect(await saveRssConnection(1, input(0))).toEqual({
            origin,
            hasReadToken: false,
            hasSessionCookie: false,
            allowCreateDisabled: false,
            revision: 1,
        });
        expect(s.rows.get(1)?.revision).toBe(1);
    });
    it("upgrades a legacy revision-zero row without replacing omitted credentials", async () => {
        const s = store([row({ revision: 0 })]);
        expect((await saveRssConnection(1, input(0))).revision).toBe(1);
        expect(s.rows.get(1)).toMatchObject({
            readTokenCipher: "old-read",
            sessionCookieCipher: "old-session",
        });
    });
    it("preserves omitted credentials on the same origin", async () => {
        const s = store([row()]);
        expect((await saveRssConnection(1, input(1))).revision).toBe(2);
        expect(s.rows.get(1)).toMatchObject({
            readTokenCipher: "old-read",
            sessionCookieCipher: "old-session",
        });
    });
    it("clears explicit null credentials", async () => {
        const s = store([row()]);
        expect(
            await saveRssConnection(1, input(1, { readToken: null, sessionCookie: null })),
        ).toMatchObject({ hasReadToken: false, hasSessionCookie: false, revision: 2 });
        expect(s.rows.get(1)).toMatchObject({ readTokenCipher: null, sessionCookieCipher: null });
    });
    it("encrypts replacements without exposing plaintext or ciphertext in the DTO", async () => {
        const s = store([row()]);
        const result = await saveRssConnection(
            1,
            input(1, { readToken: "synthetic-new-read", sessionCookie: "synthetic-new-cookie" }),
        );
        expect(decryptToken(s.rows.get(1)!.readTokenCipher!, secret)).toBe("synthetic-new-read");
        expect(decryptToken(s.rows.get(1)!.sessionCookieCipher!, secret)).toBe(
            "synthetic-new-cookie",
        );
        expect(Object.keys(result).sort()).toEqual([
            "allowCreateDisabled",
            "hasReadToken",
            "hasSessionCookie",
            "origin",
            "revision",
        ]);
    });
    it("does not inherit omitted credentials after changing origin", async () => {
        const s = store([row()]);
        await saveRssConnection(1, input(1, { origin: otherOrigin }));
        expect(s.rows.get(1)).toMatchObject({
            origin: otherOrigin,
            readTokenCipher: null,
            sessionCookieCipher: null,
        });
    });
    it("normalizes origin before deciding whether credentials may be kept", async () => {
        const s = store([row()]);
        await saveRssConnection(1, input(1, { origin: `${origin}/` }));
        expect(s.rows.get(1)?.readTokenCipher).toBe("old-read");
    });
    it("keeps creation disabled by default", async () => {
        const s = store();
        const parsed = rssConnectionSchema.parse({ origin, expectedRevision: 0 });
        await saveRssConnection(1, parsed);
        expect(s.rows.get(1)?.allowCreateDisabled).toBe(false);
    });
    it("rejects stale snapshots before any write", async () => {
        const s = store([row({ revision: 2, readTokenCipher: null })]);
        await expect(
            saveRssConnection(1, input(1, { allowCreateDisabled: true })),
        ).rejects.toMatchObject({ status: 409 });
        expect(s.queries).toHaveLength(1);
        expect(s.rows.get(1)).toMatchObject({
            revision: 2,
            readTokenCipher: null,
            allowCreateDisabled: false,
        });
    });
    it("does not recreate missing configuration using a positive revision", async () => {
        const s = store();
        await expect(saveRssConnection(1, input(1))).rejects.toMatchObject({ status: 409 });
        expect(s.rows.size).toBe(0);
    });
    it("isolates saves by user", async () => {
        const s = store([row(), row({ userId: 2 })]);
        await saveRssConnection(2, input(1, { readToken: null }));
        expect(s.rows.get(1)).toEqual(row());
        expect(s.rows.get(2)).toMatchObject({ revision: 2, readTokenCipher: null });
    });
    it.each([false, true])("allows only one concurrent writer (existing=%s)", async (existing) => {
        const s = store(existing ? [row()] : []);
        s.holdReads(2);
        const revision = existing ? 1 : 0;
        const outcomes = await Promise.allSettled([
            saveRssConnection(1, input(revision, { readToken: null })),
            saveRssConnection(1, input(revision, { allowCreateDisabled: true })),
        ]);
        expect(outcomes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        const rejected = outcomes.find((r) => r.status === "rejected") as PromiseRejectedResult;
        expect(rejected.reason).toMatchObject({ status: 409 });
        expect(s.rows.get(1)?.revision).toBe(revision + 1);
        expect(s.rows.get(1)?.readTokenCipher).toBe(null);
    });
    it("returns its own write receipt rather than a later writer's configuration", async () => {
        const s = store([row()]);
        s.afterWrite(() => {
            s.rows.set(1, row({ revision: 3, origin: otherOrigin }));
        });
        const result = await saveRssConnection(1, input(1));
        expect(result).toMatchObject({ revision: 2, origin });
        expect(s.rows.get(1)?.revision).toBe(3);
        expect(s.reads).toBe(1);
    });
    it("accepts the last non-overflowing write and refuses wraparound", async () => {
        const s = store([row({ revision: 2_147_483_646 })]);
        expect((await saveRssConnection(1, input(2_147_483_646))).revision).toBe(2_147_483_647);
        await expect(saveRssConnection(1, input(2_147_483_647))).rejects.toThrow();
        expect(s.rows.get(1)?.revision).toBe(2_147_483_647);
    });
    it.each([-1, 0.5, 2_147_483_648])(
        "fails closed for an invalid stored revision %s",
        async (revision) => {
            store([row({ revision })]);
            await expect(getRssConnection(1)).rejects.toMatchObject({ status: 502 });
            await expect(saveRssConnection(1, input(0))).rejects.toMatchObject({ status: 502 });
        },
    );
});
