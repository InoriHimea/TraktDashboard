import postgres, { type Sql } from "postgres";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { rssPauseActions } from "@trakt-dashboard/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRssPauseJournal } from "../services/rss-pause-journal.js";
import {
    rssPauseClaimSchema,
    rssPauseOutcomeSchema,
    type RssPauseClaimInput,
    type RssPauseRecordedOutcome,
} from "../services/rss-pause-record.js";

const token = "00000000-0000-4000-8000-000000000026";
const claim = (): RssPauseClaimInput => ({
    userId: 1,
    operationKey: "a".repeat(64),
    connectionNamespace: "b".repeat(64),
    connectionGeneration: 1,
    remoteTaskId: 42,
    requestDigest: "c".repeat(64),
});
const clients: Sql[] = [];
const root = () => {
    const client = postgres({
        path: "/private/tmp/TD026_UNIT_MUST_NOT_CONNECT",
        username: "td026_synthetic",
        database: "postgres",
        ssl: false,
        max: 1,
        connect_timeout: 1,
    });
    clients.push(client);
    return client;
};
afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(clients.splice(0).map((client) => client.end({ timeout: 1 })));
});

const validOutcomes: RssPauseRecordedOutcome[] = [
    ...[
        "PAUSE_NOT_OPTED_IN",
        "SCHEDULER_REBUILD_NOT_ACCEPTED",
        "INVALID_INPUT",
        "PRE_READ_FAILED",
        "TARGET_NOT_UNIQUE",
        "TARGET_UNSUPPORTED",
        "SNAPSHOT_MISMATCH",
    ].map((code) => ({ status: "not_attempted", code }) as RssPauseRecordedOutcome),
    { status: "disabled_observed_without_post" },
    { status: "handler_ack_and_disabled_observed" },
    { status: "uncertain", phase: "post", code: "POST_EXCEPTION" },
    { status: "uncertain", phase: "post", code: "ACK_UNACCEPTED" },
    { status: "uncertain", phase: "readback", code: "READBACK_FAILED" },
    { status: "uncertain", phase: "readback", code: "READBACK_MISMATCH" },
    { status: "uncertain", phase: "unknown", code: "ADAPTER_EXCEPTION" },
];
const invalidOutcomes = [
    null,
    undefined,
    {},
    { status: "started" },
    { status: "storage_uncertain", phase: "completion" },
    { status: "not_attempted" },
    { status: "not_attempted", code: "POST_EXCEPTION" },
    { status: "not_attempted", code: "INVALID_INPUT", phase: "post" },
    { status: "disabled_observed_without_post", code: "INVALID_INPUT" },
    { status: "handler_ack_and_disabled_observed", phase: "post" },
    { status: "uncertain", phase: "post", code: "READBACK_FAILED" },
    { status: "uncertain", phase: "readback", code: "POST_EXCEPTION" },
    { status: "uncertain", phase: "unknown", code: "POST_EXCEPTION" },
    { status: "uncertain", phase: "post", code: "ADAPTER_EXCEPTION" },
    {
        status: "uncertain",
        phase: "unknown",
        code: "ADAPTER_EXCEPTION",
        message: "SYNTHETIC_PRIVATE",
    },
];

describe("closed record contracts", () => {
    it.each(validOutcomes)("accepts the complete supported outcome %j", (value) => {
        expect(rssPauseOutcomeSchema.parse(value)).toEqual(value);
    });
    it.each(invalidOutcomes)("rejects an impossible or raw result combination %j", (value) => {
        expect(rssPauseOutcomeSchema.safeParse(value).success).toBe(false);
    });
    it.each([
        ["userId", 0],
        ["userId", "1"],
        ["remoteTaskId", 0],
        ["remoteTaskId", 2_147_483_648],
        ["connectionGeneration", 0],
        ["connectionGeneration", Number.MAX_SAFE_INTEGER + 1],
        ["operationKey", "a".repeat(63) + "\n"],
        ["operationKey", "a".repeat(64) + "\r\n"],
        ["connectionNamespace", "B".repeat(64)],
        ["requestDigest", "c".repeat(63)],
        ["requestDigest", "c".repeat(63) + " "],
        ["rawWire", "SYNTHETIC_PRIVATE"],
    ])("rejects unsafe claim field %s", (key, value) => {
        expect(rssPauseClaimSchema.safeParse({ ...claim(), [key as string]: value }).success).toBe(
            false,
        );
    });
    it("retains the maximum safe generation without coercion", () => {
        expect(
            rssPauseClaimSchema.parse({ ...claim(), connectionGeneration: Number.MAX_SAFE_INTEGER })
                .connectionGeneration,
        ).toBe(Number.MAX_SAFE_INTEGER);
    });
});

describe("explicit root-pool factory", () => {
    it.each([null, undefined, {}, { transaction: vi.fn() }, () => {}])(
        "does not accept an implicit DB or missing root capability",
        (value) => {
            expect(() => createRssPauseJournal(value as Sql)).toThrow(
                "RSS_PAUSE_ROOT_CLIENT_REQUIRED",
            );
        },
    );
    it.each(["savepoint", "release"])("rejects a %s handle even if it exposes begin", (key) => {
        const value = Object.assign(() => {}, { begin: vi.fn(), [key]: vi.fn() });
        expect(() => createRssPauseJournal(value as unknown as Sql)).toThrow(
            "RSS_PAUSE_ROOT_CLIENT_REQUIRED",
        );
        expect(value.begin).not.toHaveBeenCalled();
    });
    it("constructs without opening a transaction or providing cleanup/reopen APIs", () => {
        const client = root();
        const begin = vi.spyOn(client, "begin");
        const journal = createRssPauseJournal(client);
        expect(begin).not.toHaveBeenCalled();
        expect(Object.keys(journal).sort()).toEqual(["claim", "complete"]);
    });
    it("does not reflect a root-capability getter exception", () => {
        const touched = vi.fn(() => {
            throw new Error("SYNTHETIC_PRIVATE_ERROR_ACCESS");
        });
        const error = new Proxy(Object.create(null) as object, {
            get: touched,
            getPrototypeOf: touched,
            ownKeys: touched,
        });
        const value = new Proxy(() => {}, {
            get() {
                throw error;
            },
        });
        expect(() => createRssPauseJournal(value as unknown as Sql)).toThrow(
            "RSS_PAUSE_ROOT_CLIENT_REQUIRED",
        );
        expect(touched).not.toHaveBeenCalled();
    });
    it("validates metadata before beginning a transaction", async () => {
        const client = root();
        const begin = vi.spyOn(client, "begin");
        const journal = createRssPauseJournal(client);
        await expect(journal.claim({ ...claim(), remoteTaskId: 0 })).rejects.toThrow(
            "RSS_PAUSE_JOURNAL_FAILED",
        );
        expect(begin).not.toHaveBeenCalled();
    });
    it.each(["claim", "complete"])(
        "masks %s root transaction rejection without reading it",
        async (method) => {
            const client = root();
            const touched = vi.fn(() => {
                throw new Error("SYNTHETIC_PRIVATE_ERROR_ACCESS");
            });
            const error = new Proxy(Object.create(null) as object, {
                get: touched,
                getPrototypeOf: touched,
                ownKeys: touched,
            });
            const begin = vi.spyOn(client, "begin").mockRejectedValue(error);
            const journal = createRssPauseJournal(client);
            const pending =
                method === "claim"
                    ? journal.claim(claim())
                    : journal.complete(claim(), token, {
                          status: "handler_ack_and_disabled_observed",
                      });
            await expect(pending).rejects.toThrow("RSS_PAUSE_JOURNAL_FAILED");
            expect(touched).not.toHaveBeenCalled();
            expect(begin).toHaveBeenCalledTimes(1);
        },
    );
    it.each(invalidOutcomes)("does not begin completion for invalid result %j", async (outcome) => {
        const client = root();
        const begin = vi.spyOn(client, "begin");
        const journal = createRssPauseJournal(client);
        await expect(
            journal.complete(claim(), token, outcome as RssPauseRecordedOutcome),
        ).rejects.toThrow("RSS_PAUSE_JOURNAL_FAILED");
        expect(begin).not.toHaveBeenCalled();
    });
    it("rejects malformed owner tokens before a transaction", async () => {
        const client = root();
        const begin = vi.spyOn(client, "begin");
        await expect(
            createRssPauseJournal(client).complete(claim(), "bad", {
                status: "handler_ack_and_disabled_observed",
            }),
        ).rejects.toThrow("RSS_PAUSE_JOURNAL_FAILED");
        expect(begin).not.toHaveBeenCalled();
    });
});

describe("schema retention and pending-target metadata", () => {
    it("models only closed observations and no raw input columns", () => {
        const table = getTableConfig(rssPauseActions);
        expect(table.columns.map((column) => column.name)).toEqual([
            "id",
            "user_id",
            "operation_key",
            "connection_namespace",
            "connection_generation",
            "remote_task_id",
            "request_digest",
            "claim_token",
            "status",
            "result_code",
            "result_phase",
            "created_at",
            "finished_at",
        ]);
        expect(table.foreignKeys).toHaveLength(1);
        expect(table.foreignKeys[0].onDelete).toBe("restrict");
        expect(table.checks.map((check) => check.name).sort()).toEqual([
            "rss_pause_actions_bounds",
            "rss_pause_actions_outcome",
        ]);
    });
    it("keeps one key forever and only started/uncertain in the target reservation", () => {
        const table = getTableConfig(rssPauseActions);
        expect(table.indexes.map((index) => index.config.name).sort()).toEqual([
            "rss_pause_actions_pending_target_idx",
            "rss_pause_actions_user_key_idx",
        ]);
        expect(table.indexes.every((index) => index.config.unique)).toBe(true);
        const pending = table.indexes.find(
            (index) => index.config.name === "rss_pause_actions_pending_target_idx",
        )!;
        expect(new PgDialect().sqlToQuery(pending.config.where!).sql).toContain(
            "in ('started', 'uncertain')",
        );
    });
});
