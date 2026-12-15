import { createHmac } from "node:crypto";
import { drizzle } from "drizzle-orm/pg-proxy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encryptToken, decryptToken } from "../lib/encrypt.js";
import type { RssManualPausePreview } from "@trakt-dashboard/types";
import type {
    RssPauseClaimInput,
    RssPauseHistory,
    RssPauseJournal,
} from "../services/rss-pause-record.js";

const mocks = vi.hoisted(() => ({
    db: null as unknown,
    pool: vi.fn(),
    journal: vi.fn(),
}));
vi.mock("@trakt-dashboard/db", async () => ({
    ...(await vi.importActual<typeof import("@trakt-dashboard/db")>("@trakt-dashboard/db")),
    getDb: () => {
        if (!mocks.db) throw new Error("SYNTHETIC_PRIVATE_DB");
        return mocks.db;
    },
}));
vi.mock("postgres", () => ({ default: mocks.pool }));
vi.mock("../services/rss-pause-journal.js", () => ({ createRssPauseJournal: mocks.journal }));
const { previewRssManualPause, confirmRssManualPause, getRssManualPauseAvailability } =
    await import("../services/rss-manual-pause.js");

const origin = "https://nas.example.test";
const secret = "synthetic-manual-pause-secret-with-32-characters";
const cookie = "session=SYNTHETIC_PRIVATE_COOKIE";
const rootPool = { syntheticRootPool: true };
const now = Date.parse("2026-10-29T00:00:00Z");
const key = () =>
    createHmac("sha256", secret).update("rss-manual-pause-confirmation-v1").digest("hex");
const rawTask = (over: Record<string, unknown> = {}) => ({
    id: 42,
    name: "SYNTHETIC_PRIVATE_NAME",
    address: ["https://rss.example.test/feed?token=SYNTHETIC_PRIVATE_FEED"],
    parser: [7],
    interval: "30",
    uses: "D",
    uses_text: "下载",
    state: true,
    proxy: false,
    include: "",
    exclude: "",
    filter: "1000",
    filter_name: "默认",
    download_setting: 1,
    save_path: "/SYNTHETIC_PRIVATE_PATH",
    recognization: "Y",
    over_edition: 0,
    sites: null,
    filter_args: null,
    counter: "1",
    update_time: "2026-10-29",
    ...over,
});
type Row = { userId: number; origin: string; revision: number; sessionCookieCipher: string | null };
const row = (extra: Partial<Row> = {}): Row => ({
    userId: 1,
    origin,
    revision: 4,
    sessionCookieCipher: encryptToken(cookie, secret),
    ...extra,
});
const rows = new Map<number, Row>();
const records = new Map<string, { input: RssPauseClaimInput; outcome: RssPauseHistory }>();
const queries: string[] = [];
let locks = 0;
let transactions = 0;
let transactionFailure: "before" | "after" | null = null;
let afterRead: (() => void) | undefined;
let task = rawTask();
let fetchHook: ((command: string) => void) | undefined;
const fetchMock = vi.fn<typeof fetch>();
const store = {
    claim: vi.fn<RssPauseJournal["claim"]>(),
    complete: vi.fn<RssPauseJournal["complete"]>(),
};
const response = (value: unknown, url = `${origin}/do`, status = 200) => {
    const result = new Response(JSON.stringify(value), { status });
    Object.defineProperty(result, "url", { value: url });
    return result;
};
const input = () => ({ taskId: 42, expectedConnectionRevision: 4 });
const confirm = (preview: RssManualPausePreview, extra = {}) => ({
    confirmation: preview.confirmation,
    confirmWholeTask: true,
    acceptGlobalSchedulerRebuild: true,
    ...extra,
});
async function preview() {
    return previewRssManualPause(1, input());
}
function tokenWith(preview: RssManualPausePreview, patch: Record<string, unknown>) {
    return encryptToken(
        JSON.stringify({ ...JSON.parse(decryptToken(preview.confirmation!, key())), ...patch }),
        key(),
    );
}

beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    vi.stubEnv("RSS_MANUAL_PAUSE_ENABLED", "true");
    vi.stubEnv("API_SECRET", secret);
    vi.stubEnv("DATABASE_URL", "postgresql://synthetic.invalid/manual-test");
    vi.stubEnv("RSS_NAS_ALLOWED_ORIGINS", `${origin},https://other.example.test`);
    rows.clear();
    records.clear();
    queries.length = 0;
    rows.set(1, row());
    locks = 0;
    transactions = 0;
    transactionFailure = null;
    afterRead = undefined;
    task = rawTask();
    fetchHook = undefined;
    const tx = drizzle(async (query, params) => {
        queries.push(query);
        expect(query).toContain('where "rss_connections"."user_id" = $1');
        expect(query).toContain("for share nowait");
        expect(query).not.toContain("read_token_cipher");
        const found = rows.get(Number(params[0]));
        const snapshot = found
            ? [found.userId, found.origin, found.revision, found.sessionCookieCipher]
            : null;
        afterRead?.();
        return { rows: snapshot ? [snapshot] : [] };
    });
    mocks.db = {
        transaction: async (action: (db: typeof tx) => Promise<unknown>) => {
            transactions++;
            if (transactionFailure === "before") throw new Error("SYNTHETIC_PRIVATE_LOCK_FAILURE");
            locks++;
            try {
                const result = await action(tx);
                if (transactionFailure === "after")
                    throw new Error("SYNTHETIC_PRIVATE_COMMIT_FAILURE");
                return result;
            } finally {
                locks--;
            }
        },
    };
    mocks.pool.mockReturnValue(rootPool);
    mocks.journal.mockReturnValue(store);
    store.claim.mockReset().mockImplementation(async (value) => {
        expect(locks).toBeGreaterThan(0);
        const id = `${value.userId}:${value.operationKey}`;
        const old = records.get(id);
        if (old)
            return JSON.stringify(old.input) === JSON.stringify(value)
                ? { kind: "replay", record: old.outcome }
                : { kind: "key-mismatch" };
        if (
            [...records.values()].some(
                ({ input: other, outcome }) =>
                    ["started", "uncertain"].includes(outcome.status) &&
                    other.userId === value.userId &&
                    other.connectionNamespace === value.connectionNamespace &&
                    other.connectionGeneration === value.connectionGeneration &&
                    other.remoteTaskId === value.remoteTaskId,
            )
        )
            return { kind: "target-held" };
        records.set(id, { input: structuredClone(value), outcome: { status: "started" } });
        return { kind: "claimed", claimToken: "00000000-0000-4000-8000-000000000032" };
    });
    store.complete.mockReset().mockImplementation(async (value, _token, outcome) => {
        expect(locks).toBeGreaterThan(0);
        const record = records.get(`${value.userId}:${value.operationKey}`);
        if (!record) return false;
        record.outcome = structuredClone(outcome);
        return true;
    });
    fetchMock.mockReset().mockImplementation(async (url, init) => {
        expect(locks).toBeGreaterThan(0);
        expect(init?.headers).toMatchObject({ Cookie: cookie });
        const { cmd, data } = JSON.parse(String(init?.body));
        fetchHook?.(cmd);
        if (cmd === "get_userrss_task") {
            expect(data).toEqual({ id: 42 });
            return response({ code: 0, detail: task }, String(url));
        }
        expect(cmd).toBe("check_userrss_task");
        expect(data).toEqual({ ids: [42], flag: "disable" });
        task = { ...task, state: false };
        return response({ code: 0, msg: "" }, String(url));
    });
    vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
    expect(locks).toBe(0);
    mocks.db = null;
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

describe("manual pause default-off configuration", () => {
    it.each([undefined, "", "false", "1", "TRUE"])(
        "rejects non-opt-in flag %s without DB or network",
        async (flag) => {
            vi.stubEnv("RSS_MANUAL_PAUSE_ENABLED", flag);
            expect(getRssManualPauseAvailability()).toEqual({
                enabled: false,
                scope: "whole-task",
                automatic: false,
            });
            await expect(preview()).rejects.toMatchObject({ status: 403 });
            await expect(confirmRssManualPause(1, {})).rejects.toMatchObject({ status: 403 });
            expect(transactions).toBe(0);
            expect(fetchMock).not.toHaveBeenCalled();
            expect(store.claim).not.toHaveBeenCalled();
        },
    );
    it.each([undefined, "", "x".repeat(31)])(
        "does not use a development fallback secret %s",
        async (value) => {
            vi.stubEnv("API_SECRET", value);
            expect(getRssManualPauseAvailability().enabled).toBe(false);
            await expect(preview()).rejects.toMatchObject({ status: 503 });
            expect(transactions).toBe(0);
            expect(fetchMock).not.toHaveBeenCalled();
        },
    );
    it("lazily builds a separate root journal pool only for confirmation", async () => {
        vi.resetModules();
        const fresh = await import("../services/rss-manual-pause.js");
        const p = await fresh.previewRssManualPause(1, input());
        expect(mocks.pool).not.toHaveBeenCalled();
        await fresh.confirmRssManualPause(1, confirm(p));
        expect(mocks.pool).toHaveBeenCalledExactlyOnceWith(
            "postgresql://synthetic.invalid/manual-test",
            { max: 2, connect_timeout: 5 },
        );
        expect(mocks.journal).toHaveBeenCalledExactlyOnceWith(rootPool);
        await fresh.confirmRssManualPause(1, confirm(p));
        expect(mocks.pool).toHaveBeenCalledOnce();
    });
});

describe("owner-bound encrypted previews", () => {
    it.each([0, -1, 1.5, "1", null, 2_147_483_648])(
        "rejects invalid authenticated ID %s",
        async (userId) => {
            await expect(previewRssManualPause(userId as number, input())).rejects.toMatchObject({
                status: 400,
            });
            expect(transactions).toBe(0);
        },
    );
    it.each([
        { taskId: 0 },
        { taskId: "42" },
        { taskId: 2_147_483_648 },
        { expectedConnectionRevision: -1 },
        { expectedConnectionRevision: "4" },
        { userId: 2 },
        { origin: "https://other.example.test" },
        { sessionCookie: "PRIVATE" },
        { connectionNamespace: "a".repeat(64) },
        { operationKey: "a".repeat(64) },
    ])("rejects injected or invalid preview fields %#", async (extra) => {
        await expect(previewRssManualPause(1, { ...input(), ...extra })).rejects.toMatchObject({
            status: 400,
        });
        expect(transactions).toBe(0);
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it("returns no task names, private feeds, raw config, paths or session credentials", async () => {
        const p = await preview();
        expect(p).toMatchObject({
            taskId: 42,
            enabled: true,
            connectionRevision: 4,
            scope: "whole-task",
            automatic: false,
        });
        expect(p.observedAt).toBe(new Date(now).toISOString());
        expect(p.expiresAt).toBe(new Date(now + 120_000).toISOString());
        expect(JSON.stringify(p)).not.toContain("SYNTHETIC_PRIVATE");
        const opened = JSON.parse(decryptToken(p.confirmation!, key()));
        expect(opened).toMatchObject({
            purpose: "rss-manual-pause-v1",
            userId: 1,
            taskId: 42,
            connectionRevision: 4,
        });
        expect(opened.operationKey).toMatch(/^[a-f0-9]{64}$/);
        expect(opened.pauseRequestWire).toContain("SYNTHETIC_PRIVATE_FEED");
        expect(JSON.stringify(opened)).not.toContain(cookie);
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(store.claim).not.toHaveBeenCalled();
    });
    it("returns a non-executable observation for an already-disabled task", async () => {
        task.state = false;
        expect(await preview()).toMatchObject({
            enabled: false,
            confirmation: null,
            expiresAt: null,
        });
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(store.claim).not.toHaveBeenCalled();
    });
    it("does not borrow another user's connection", async () => {
        await expect(previewRssManualPause(2, input())).rejects.toMatchObject({ status: 409 });
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it.each([
        { revision: 5 },
        { revision: -1 },
        { sessionCookieCipher: null },
        { sessionCookieCipher: cookie },
        { sessionCookieCipher: "v1:invalid" },
        { userId: 2 },
    ])("rejects missing, legacy plaintext, invalid or stale connection %#", async (extra) => {
        rows.set(1, row(extra));
        await expect(preview()).rejects.toMatchObject({ status: 409 });
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it("rejects non-allowlisted origins without network or leaked errors", async () => {
        rows.set(1, row({ origin: "https://private.invalid" }));
        const error = await preview().catch((e: Error) => e);
        expect(error).toMatchObject({ status: 502 });
        expect(String(error)).not.toContain("private.invalid");
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it("bounds the encrypted confirmation to fit the API's body limit", async () => {
        task.include = "a".repeat(6000);
        task.exclude = "b".repeat(6000);
        await expect(preview()).rejects.toMatchObject({ status: 409 });
        expect(store.claim).not.toHaveBeenCalled();
    });
    it("does not mistake business authentication rejection for a task", async () => {
        fetchMock.mockResolvedValueOnce(response({ code: 403, detail: task }));
        await expect(preview()).rejects.toMatchObject({ status: 502 });
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(store.claim).not.toHaveBeenCalled();
    });
});

describe("explicit bound confirmation and durable coordination", () => {
    it("runs preview then exactly one pause/readback and replays without more NAS requests", async () => {
        const p = await preview();
        expect(await confirmRssManualPause(1, confirm(p))).toEqual({
            status: "recorded",
            result: { status: "handler_ack_and_disabled_observed" },
        });
        expect(fetchMock).toHaveBeenCalledTimes(4);
        expect(await confirmRssManualPause(1, confirm(p))).toEqual({
            status: "historical_replay",
            record: { status: "handler_ack_and_disabled_observed" },
        });
        expect(fetchMock).toHaveBeenCalledTimes(4);
        expect(store.complete).toHaveBeenCalledOnce();
    });
    it.each([
        { confirmWholeTask: false },
        { confirmWholeTask: "true" },
        { acceptGlobalSchedulerRebuild: false },
        { userId: 2 },
        { taskId: 99 },
        { operationKey: "c".repeat(64) },
        { expectedConnectionRevision: 6 },
        { confirmation: "{}" },
        { confirmation: "x".repeat(24_001) },
    ])(
        "rejects incomplete intent or injected confirmation fields %# before database",
        async (extra) => {
            const p = await preview();
            transactions = 0;
            fetchMock.mockClear();
            await expect(confirmRssManualPause(1, confirm(p, extra))).rejects.toMatchObject({
                status: 400,
            });
            expect(transactions).toBe(0);
            expect(fetchMock).not.toHaveBeenCalled();
            expect(store.claim).not.toHaveBeenCalled();
        },
    );
    it("rejects another authenticated user before reading their connection", async () => {
        const p = await preview();
        rows.set(2, row({ userId: 2 }));
        transactions = 0;
        await expect(confirmRssManualPause(2, confirm(p))).rejects.toMatchObject({ status: 403 });
        expect(transactions).toBe(0);
        expect(store.claim).not.toHaveBeenCalled();
    });
    it.each(["plaintext", "modified", "wrong-domain", "wrong-purpose", "extra-field"])(
        "rejects %s confirmation",
        async (kind) => {
            const p = await preview();
            const contents = JSON.parse(decryptToken(p.confirmation!, key()));
            const token =
                kind === "plaintext"
                    ? JSON.stringify(contents)
                    : kind === "modified"
                      ? p.confirmation!.slice(0, -2) +
                        (p.confirmation!.endsWith("00") ? "01" : "00")
                      : kind === "wrong-domain"
                        ? encryptToken(JSON.stringify(contents), secret)
                        : tokenWith(
                              p,
                              kind === "wrong-purpose" ? { purpose: "other" } : { extra: true },
                          );
            await expect(
                confirmRssManualPause(1, confirm(p, { confirmation: token })),
            ).rejects.toMatchObject({ status: 400 });
            expect(store.claim).not.toHaveBeenCalled();
        },
    );
    it.each([-1, 120_000, 120_001])("rejects clock offset %s before DB/network", async (offset) => {
        const p = await preview();
        transactions = 0;
        fetchMock.mockClear();
        vi.setSystemTime(now + offset);
        await expect(confirmRssManualPause(1, confirm(p))).rejects.toMatchObject({ status: 409 });
        expect(transactions).toBe(0);
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it("checks expiration again after the row lock is acquired", async () => {
        const p = await preview();
        fetchMock.mockClear();
        afterRead = () => vi.setSystemTime(now + 120_000);
        await expect(confirmRssManualPause(1, confirm(p))).rejects.toMatchObject({ status: 409 });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(store.claim).not.toHaveBeenCalled();
    });
    it.each(["claim", "pre-read"])(
        "does not write when %s crosses the confirmation deadline",
        async (phase) => {
            const p = await preview();
            const operationKey = JSON.parse(decryptToken(p.confirmation!, key())).operationKey;
            vi.setSystemTime(now + 119_999);
            fetchMock.mockClear();
            if (phase === "claim") {
                const claim = store.claim.getMockImplementation()!;
                store.claim.mockImplementationOnce(async (value) => {
                    const receipt = await claim(value);
                    vi.setSystemTime(now + 120_000);
                    return receipt;
                });
            } else {
                fetchHook = (cmd) => {
                    if (cmd === "get_userrss_task") vi.setSystemTime(now + 120_000);
                };
            }
            expect(await confirmRssManualPause(1, confirm(p))).toMatchObject({
                status: "recorded",
                result: { status: "not_attempted" },
            });
            expect(fetchMock).toHaveBeenCalledTimes(phase === "claim" ? 0 : 1);
            expect(
                fetchMock.mock.calls.some(
                    ([, options]) => JSON.parse(String(options?.body)).cmd === "check_userrss_task",
                ),
            ).toBe(false);
            expect(records.size).toBe(1);
            expect(records.get(`1:${operationKey}`)?.outcome.status).toBe("not_attempted");
            expect(store.complete).toHaveBeenCalledOnce();
        },
    );
    it.each(["revision", "credentials", "origin"])(
        "invalidates preview after %s changes",
        async (field) => {
            const p = await preview();
            const current = rows.get(1)!;
            if (field === "revision") current.revision++;
            if (field === "credentials") current.sessionCookieCipher = encryptToken(cookie, secret);
            if (field === "origin") current.origin = "https://other.example.test";
            fetchMock.mockClear();
            await expect(confirmRssManualPause(1, confirm(p))).rejects.toMatchObject({
                status: 409,
            });
            expect(fetchMock).not.toHaveBeenCalled();
            expect(store.claim).not.toHaveBeenCalled();
        },
    );
    it("records drift as not-attempted rather than writing a changed task", async () => {
        const p = await preview();
        task.save_path = "/changed";
        expect(await confirmRssManualPause(1, confirm(p))).toMatchObject({
            status: "recorded",
            result: { status: "not_attempted", code: "SNAPSHOT_MISMATCH" },
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    it("records post failure without retry or exposing upstream details", async () => {
        const p = await preview();
        fetchHook = (cmd) => {
            if (cmd === "check_userrss_task") throw new Error("SYNTHETIC_PRIVATE_REMOTE");
        };
        const result = await confirmRssManualPause(1, confirm(p));
        expect(result).toEqual({
            status: "recorded",
            result: { status: "uncertain", phase: "post", code: "POST_EXCEPTION" },
        });
        expect(JSON.stringify(result)).not.toContain("SYNTHETIC_PRIVATE");
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });
    it("does not escape an uncertain hold after revision and credential changes", async () => {
        const p = await preview();
        fetchHook = (cmd) => {
            if (cmd === "check_userrss_task") throw new Error("POST_FAILURE");
        };
        await confirmRssManualPause(1, confirm(p));
        rows.set(1, row({ revision: 5 }));
        fetchHook = undefined;
        const next = await previewRssManualPause(1, { ...input(), expectedConnectionRevision: 5 });
        fetchMock.mockClear();
        expect(await confirmRssManualPause(1, confirm(next))).toEqual({
            status: "not_started",
            code: "TARGET_HELD",
        });
        expect(fetchMock).not.toHaveBeenCalled();
        const bindings = store.claim.mock.calls.map(([value]) => value);
        expect(bindings[0].connectionNamespace).toBe(bindings[1].connectionNamespace);
        expect(bindings[0].connectionGeneration).toBe(bindings[1].connectionGeneration);
    });
    it("deduplicates simultaneous confirmation of one token", async () => {
        const p = await preview();
        const results = await Promise.all([
            confirmRssManualPause(1, confirm(p)),
            confirmRssManualPause(1, confirm(p)),
        ]);
        expect(results.map((result) => result.status).sort()).toEqual([
            "historical_replay",
            "recorded",
        ]);
        expect(
            fetchMock.mock.calls.filter(
                ([, options]) => JSON.parse(String(options?.body)).cmd === "check_userrss_task",
            ),
        ).toHaveLength(1);
    });
    it("holds the target across two separate live previews", async () => {
        const first = await preview();
        const second = await preview();
        const results = await Promise.all([
            confirmRssManualPause(1, confirm(first)),
            confirmRssManualPause(1, confirm(second)),
        ]);
        expect(results).toContainEqual({ status: "not_started", code: "TARGET_HELD" });
        expect(
            fetchMock.mock.calls.filter(
                ([, options]) => JSON.parse(String(options?.body)).cmd === "check_userrss_task",
            ),
        ).toHaveLength(1);
    });
    it("returns storage uncertainty when claim fails, with zero new HTTP", async () => {
        const p = await preview();
        fetchMock.mockClear();
        store.claim.mockRejectedValueOnce(new Error("SYNTHETIC_PRIVATE_DB"));
        expect(await confirmRssManualPause(1, confirm(p))).toEqual({
            status: "storage_uncertain",
            phase: "claim",
        });
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it("does not resubmit after completion receipt loss", async () => {
        const p = await preview();
        store.complete.mockResolvedValueOnce(false);
        expect(await confirmRssManualPause(1, confirm(p))).toEqual({
            status: "storage_uncertain",
            phase: "completion",
        });
        expect(await confirmRssManualPause(1, confirm(p))).toEqual({
            status: "historical_replay",
            record: { status: "started" },
        });
        expect(fetchMock).toHaveBeenCalledTimes(4);
    });
    it("keeps the independently committed journal result if the connection transaction fails to end", async () => {
        const p = await preview();
        transactionFailure = "after";
        expect(await confirmRssManualPause(1, confirm(p))).toEqual({
            status: "recorded",
            result: { status: "handler_ack_and_disabled_observed" },
        });
        expect(await confirmRssManualPause(1, confirm(p))).toEqual({
            status: "historical_replay",
            record: { status: "handler_ack_and_disabled_observed" },
        });
        expect(fetchMock).toHaveBeenCalledTimes(4);
    });
    it("fails before any journal/HTTP when the connection lock cannot be acquired", async () => {
        const p = await preview();
        transactionFailure = "before";
        fetchMock.mockClear();
        const error = await confirmRssManualPause(1, confirm(p)).catch((e: Error) => e);
        expect(error).toMatchObject({ status: 503 });
        expect(String(error)).not.toContain("SYNTHETIC_PRIVATE");
        expect(fetchMock).not.toHaveBeenCalled();
        expect(store.claim).not.toHaveBeenCalled();
    });
    it("does not keep a token usable after the feature is disabled or the key rotates", async () => {
        const p = await preview();
        fetchMock.mockClear();
        vi.stubEnv("RSS_MANUAL_PAUSE_ENABLED", "false");
        await expect(confirmRssManualPause(1, confirm(p))).rejects.toMatchObject({ status: 403 });
        vi.stubEnv("RSS_MANUAL_PAUSE_ENABLED", "true");
        vi.stubEnv("API_SECRET", "x".repeat(32));
        await expect(confirmRssManualPause(1, confirm(p))).rejects.toMatchObject({ status: 400 });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(store.claim).not.toHaveBeenCalled();
    });
});
