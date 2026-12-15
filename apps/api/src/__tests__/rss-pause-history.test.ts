import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/pg-proxy";
import { listRssPauseActions, rssPauseHistoryQuerySchema } from "../services/rss-pause-history.js";

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@trakt-dashboard/db", async () => ({
    ...(await vi.importActual<typeof import("@trakt-dashboard/db")>("@trakt-dashboard/db")),
    getDb: () => {
        if (!state.db) throw new Error("REAL_DB_FORBIDDEN");
        return state.db;
    },
}));
vi.mock("../services/rss-nas.js", () => ({
    NasRssClient: class {
        constructor() {
            throw new Error("NAS_FORBIDDEN");
        }
    },
    findExactCreatedTask: () => {
        throw new Error("NAS_FORBIDDEN");
    },
}));

type Row = {
    userId: number;
    id: number;
    remoteTaskId: number;
    status: string;
    resultCode: string | null;
    resultPhase: string | null;
    createdAt: string;
    finishedAt: string | null;
};
const row = (id: number, extra: Partial<Row> = {}): Row => ({
    userId: 1,
    id,
    remoteTaskId: 146,
    status: "started",
    resultCode: null,
    resultPhase: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    finishedAt: null,
    ...extra,
});
function store(rows: Row[], returnedRows?: Row[]) {
    const calls: { sql: string; params: unknown[] }[] = [];
    state.db = drizzle(async (sql, params) => {
        calls.push({ sql, params });
        expect(sql).toMatch(/^select /);
        expect(sql).toContain('"rss_pause_actions"."user_id" = $1');
        expect(sql).toContain('order by "rss_pause_actions"."id" desc');
        const beforeId = sql.includes('"rss_pause_actions"."id" < $2')
            ? Number(params[1])
            : Infinity;
        const selected =
            returnedRows ??
            rows
                .filter((r) => r.userId === params[0] && r.id < beforeId)
                .sort((a, b) => b.id - a.id)
                .slice(0, Number(params[params.length - 1]));
        return {
            rows: selected.map((r) => [
                r.id,
                r.remoteTaskId,
                r.status,
                r.resultCode,
                r.resultPhase,
                r.createdAt,
                r.finishedAt,
            ]),
        };
    });
    return calls;
}
beforeEach(() => {
    state.db = null;
    vi.stubGlobal(
        "fetch",
        vi.fn(() => {
            throw new Error("NETWORK_FORBIDDEN");
        }),
    );
});
afterEach(() => {
    state.db = null;
    vi.unstubAllGlobals();
});

describe("local RSS pause action history", () => {
    it("returns an explicitly historical, non-executable empty page", async () => {
        const calls = store([]);
        expect(await listRssPauseActions(1)).toEqual({
            actions: [],
            nextCursor: null,
            historical: true,
            remoteVerified: false,
            executionAllowed: false,
        });
        expect(calls).toHaveLength(1);
        expect(calls[0].params).toEqual([1, 21]);
        expect(fetch).not.toHaveBeenCalled();
    });
    it("scopes records to the authenticated owner and omits sensitive columns in SQL", async () => {
        const calls = store([row(9, { userId: 2 }), row(8)]);
        const page = await listRssPauseActions(1);
        expect(page.actions.map((r) => r.id)).toEqual([8]);
        expect(Object.keys(page.actions[0]).sort()).toEqual([
            "createdAt",
            "finishedAt",
            "id",
            "outcome",
            "remoteTaskId",
        ]);
        const projection = calls[0].sql.split(" from ")[0];
        for (const field of [
            "claim_token",
            "operation_key",
            "request_digest",
            "connection_namespace",
            "connection_generation",
            "user_id",
        ]) {
            expect(projection).not.toContain(field);
        }
    });
    it("uses a strict descending ID cursor without repeating the boundary row", async () => {
        store([row(5), row(4), row(3), row(2), row(1)]);
        const first = await listRssPauseActions(1, { limit: "2" });
        expect(first.actions.map((r) => r.id)).toEqual([5, 4]);
        expect(first.nextCursor).toBe(4);
        const second = await listRssPauseActions(1, { beforeId: first.nextCursor, limit: 2 });
        expect(second.actions.map((r) => r.id)).toEqual([3, 2]);
        expect(second.nextCursor).toBe(2);
        const final = await listRssPauseActions(1, { beforeId: second.nextCursor, limit: 2 });
        expect(final.actions.map((r) => r.id)).toEqual([1]);
        expect(final.nextCursor).toBeNull();
    });
    it("bounds a maximum-size query to 51 rows", async () => {
        const calls = store(Array.from({ length: 60 }, (_, i) => row(i + 1)));
        const page = await listRssPauseActions(1, { limit: 50 });
        expect(page.actions).toHaveLength(50);
        expect(page.nextCursor).toBe(11);
        expect(calls[0].params).toEqual([1, 51]);
    });
    it.each([
        { beforeId: 0 },
        { beforeId: -1 },
        { beforeId: "01" },
        { beforeId: "1e3" },
        { beforeId: "2147483648" },
        { beforeId: ["1", "2"] },
        { beforeId: true },
        { limit: 0 },
        { limit: 51 },
        { limit: 1.5 },
        { limit: null },
        { limit: "" },
        { userId: 2 },
        { operationKey: "private-key" },
    ])("rejects invalid paging input before accessing DB: %j", async (input) => {
        expect(rssPauseHistoryQuerySchema.safeParse(input).success).toBe(false);
        await expect(listRssPauseActions(1, input)).rejects.toThrow();
    });
    it.each([0, -1, 1.5, 2_147_483_648])(
        "rejects invalid owner %s before accessing DB",
        async (userId) => {
            await expect(listRssPauseActions(userId)).rejects.toThrow();
        },
    );
    it.each([
        "PAUSE_NOT_OPTED_IN",
        "SCHEDULER_REBUILD_NOT_ACCEPTED",
        "INVALID_INPUT",
        "PRE_READ_FAILED",
        "TARGET_NOT_UNIQUE",
        "TARGET_UNSUPPORTED",
        "SNAPSHOT_MISMATCH",
    ])("projects controlled not-attempted code %s", async (code) => {
        store([
            row(1, {
                status: "not_attempted",
                resultCode: code,
                finishedAt: "2026-01-01T00:00:01.000Z",
            }),
        ]);
        const page = await listRssPauseActions(1);
        expect(page.actions[0].outcome).toEqual({ status: "not_attempted", code });
        expect(page.executionAllowed).toBe(false);
    });
    it.each([
        ["post", "POST_EXCEPTION"],
        ["post", "ACK_UNACCEPTED"],
        ["readback", "READBACK_FAILED"],
        ["readback", "READBACK_MISMATCH"],
        ["unknown", "ADAPTER_EXCEPTION"],
    ])("preserves uncertain phase/code %s/%s without claiming disabled", async (phase, code) => {
        store([
            row(1, {
                status: "uncertain",
                resultPhase: phase,
                resultCode: code,
                finishedAt: "2026-01-01T00:00:01.000Z",
            }),
        ]);
        const page = await listRssPauseActions(1);
        expect(page.actions[0].outcome).toEqual({ status: "uncertain", phase, code });
        expect(page.remoteVerified).toBe(false);
    });
    it.each(["disabled_observed_without_post", "handler_ack_and_disabled_observed"])(
        "returns %s only as a historical observation",
        async (status) => {
            store([row(1, { status, finishedAt: "2026-01-01T00:00:01.000Z" })]);
            const page = await listRssPauseActions(1);
            expect(page.actions[0].outcome).toEqual({ status });
            expect(page).toMatchObject({
                historical: true,
                remoteVerified: false,
                executionAllowed: false,
            });
        },
    );
    it.each([
        { status: "enabled" },
        {
            status: "not_attempted",
            resultCode: "RAW_PRIVATE_ERROR",
            finishedAt: "2026-01-01T00:00:01.000Z",
        },
        {
            status: "uncertain",
            resultPhase: "post",
            resultCode: "READBACK_FAILED",
            finishedAt: "2026-01-01T00:00:01.000Z",
        },
        { resultCode: "RAW_PRIVATE_ERROR" },
        { resultPhase: "post" },
        { finishedAt: "2026-01-01T00:00:01.000Z" },
        { status: "disabled_observed_without_post" },
        { createdAt: "invalid-date" },
        { remoteTaskId: 0 },
    ])("rejects a malformed persisted record without echoing its fields: %j", async (invalid) => {
        store([row(1, invalid)]);
        await expect(listRssPauseActions(1)).rejects.toMatchObject({
            status: 502,
            message: "本地暂停历史记录无效；未查询或更改NAS",
        });
    });
    it.each([
        { returned: [row(2), row(2)], beforeId: 3 },
        { returned: [row(1), row(2)], beforeId: 3 },
        { returned: [row(2)], beforeId: 2 },
    ])("refuses inconsistent DB pagination", async ({ returned, beforeId }) => {
        store([], returned);
        await expect(listRssPauseActions(1, { beforeId })).rejects.toMatchObject({ status: 502 });
    });
    it.each([20, 50])(
        "rejects the whole page when the lookahead row after %i visible rows is invalid",
        async (limit) => {
            const rows = Array.from({ length: limit }, (_, index) => row(limit + 1 - index));
            rows.push(
                row(1, {
                    status: "not_attempted",
                    resultCode: "PRIVATE_LOOKAHEAD_ERROR",
                    finishedAt: "2026-01-01T00:00:01.000Z",
                }),
            );
            const calls = store(rows);
            await expect(
                listRssPauseActions(1, limit === 20 ? {} : { limit }),
            ).rejects.toMatchObject({
                status: 502,
                message: "本地暂停历史记录无效；未查询或更改NAS",
            });
            expect(calls[0].params).toEqual([1, limit + 1]);
        },
    );
    it("rejects a result larger than the requested bound", async () => {
        store([], [row(4), row(3), row(2)]);
        await expect(listRssPauseActions(1, { limit: 1 })).rejects.toMatchObject({ status: 502 });
    });
});
