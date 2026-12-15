import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coordinateRssPause } from "../services/rss-pause-coordinator.js";
import { parseNasRssListing } from "../services/rss-nas.js";
import type { NasRssPauseIntent, NasRssPauseIo } from "../services/rss-nas-pause.js";
import type { RssPauseJournal, RssPauseHistory } from "../services/rss-pause-record.js";

const token = "00000000-0000-4000-8000-000000000026";
const rawTask = (over: Record<string, unknown> = {}) => ({
    id: 42,
    name: "SYNTHETIC_PRIVATE_TASK",
    address: ["https://rss.example.test/SYNTHETIC_PRIVATE_FEED"],
    parser: [7],
    interval: 30,
    uses: "D",
    state: true,
    include: "SYNTHETIC_PRIVATE_INCLUDE",
    exclude: "SYNTHETIC_PRIVATE_EXCLUDE",
    filter: 2,
    download_setting: 3,
    save_path: "/SYNTHETIC_PRIVATE_DOWNLOADS",
    proxy: false,
    ...over,
});
const listing = (tasks: unknown[] = [rawTask()]) => ({
    code: 0,
    success: false,
    data: { tasks, parsers: [{ id: 7, name: "XML" }] },
});
const pauseRequest = (over: Record<string, unknown> = {}) => ({
    taskId: 42,
    expectedTask: parseNasRssListing(listing([rawTask(over)])).tasks[0],
});
const input = (over: Record<string, unknown> = {}) => ({
    userId: 1,
    operationKey: "a".repeat(64),
    connectionNamespace: "b".repeat(64),
    connectionGeneration: 1,
    remoteTaskId: 42,
    pauseRequestWire: JSON.stringify(pauseRequest()),
    ...over,
});
const intent = (): NasRssPauseIntent => ({
    allowPauseForThisCall: true,
    acceptGlobalSchedulerRebuild: true,
});
const makeJournal = () => ({
    claim: vi
        .fn<RssPauseJournal["claim"]>()
        .mockResolvedValue({ kind: "claimed", claimToken: token }),
    complete: vi.fn<RssPauseJournal["complete"]>().mockResolvedValue(true),
});
const makeIo = () => ({
    list: vi
        .fn<NasRssPauseIo["list"]>()
        .mockResolvedValueOnce(listing())
        .mockResolvedValueOnce(listing([rawTask({ state: false })])),
    postJson: vi.fn<NasRssPauseIo["postJson"]>().mockResolvedValue({ code: 0, msg: "" }),
});
const zero = (journal: ReturnType<typeof makeJournal>, io: ReturnType<typeof makeIo>) => {
    expect(journal.claim).not.toHaveBeenCalled();
    expect(journal.complete).not.toHaveBeenCalled();
    expect(io.list).not.toHaveBeenCalled();
    expect(io.postJson).not.toHaveBeenCalled();
};
const noNas = (io: ReturnType<typeof makeIo>) => {
    expect(io.list).not.toHaveBeenCalled();
    expect(io.postJson).not.toHaveBeenCalled();
};
const fetchMock = vi.fn(() => {
    throw new Error("SYNTHETIC_NO_REAL_HTTP");
});
beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

function poison() {
    const touched = vi.fn(() => {
        throw new Error("SYNTHETIC_PRIVATE_ERROR_ACCESS");
    });
    const value = new Proxy(Object.create(null) as object, {
        get: touched,
        getPrototypeOf: touched,
        ownKeys: touched,
    });
    return { value, touched };
}

describe("default-off coordination and bounded wire snapshot", () => {
    it("does not even inspect injected objects or input without intent", async () => {
        const get = vi.fn(() => {
            throw new Error("SYNTHETIC_MUST_NOT_INSPECT");
        });
        const value = new Proxy({}, { get });
        expect(
            await coordinateRssPause(value as RssPauseJournal, value as NasRssPauseIo, value),
        ).toEqual({ status: "not_started", code: "PAUSE_NOT_OPTED_IN" });
        expect(get).not.toHaveBeenCalled();
    });
    it.each([false, undefined, null, 0, 1, "true", {}, []].map((value) => [value]))(
        "requires strict per-call pause intent: %j",
        async (value) => {
            const journal = makeJournal();
            const io = makeIo();
            expect(
                await coordinateRssPause(journal, io, input(), {
                    ...intent(),
                    allowPauseForThisCall: value,
                } as NasRssPauseIntent),
            ).toEqual({ status: "not_started", code: "PAUSE_NOT_OPTED_IN" });
            zero(journal, io);
        },
    );
    it.each([false, undefined, null, 0, 1, "true", {}, []].map((value) => [value]))(
        "requires separate scheduler acceptance: %j",
        async (value) => {
            const journal = makeJournal();
            const io = makeIo();
            expect(
                await coordinateRssPause(journal, io, input(), {
                    ...intent(),
                    acceptGlobalSchedulerRebuild: value,
                } as NasRssPauseIntent),
            ).toEqual({ status: "not_started", code: "SCHEDULER_REBUILD_NOT_ACCEPTED" });
            zero(journal, io);
        },
    );
    it.each([
        ["userId", 0],
        ["userId", -1],
        ["userId", "1"],
        ["userId", 2_147_483_648],
        ["operationKey", "A".repeat(64)],
        ["operationKey", "a".repeat(63)],
        ["operationKey", "a".repeat(64) + "\n"],
        ["connectionNamespace", null],
        ["connectionNamespace", "b".repeat(63) + "\n"],
        ["connectionGeneration", 0],
        ["connectionGeneration", 1.5],
        ["connectionGeneration", Number.MAX_SAFE_INTEGER + 1],
        ["remoteTaskId", 0],
        ["remoteTaskId", "42"],
        ["remoteTaskId", NaN],
        ["extra", true],
    ])("rejects invalid scope field %s before persistence", async (field, value) => {
        const journal = makeJournal();
        const io = makeIo();
        expect(
            await coordinateRssPause(journal, io, input({ [field as string]: value }), intent()),
        ).toEqual({ status: "not_started", code: "INVALID_INPUT" });
        zero(journal, io);
    });
    it.each([null, undefined, 1, true, [], {}, new String("{}")].map((value) => [value]))(
        "does not coerce a non-string wire: %j",
        async (wire) => {
            const journal = makeJournal();
            const io = makeIo();
            expect(
                await coordinateRssPause(journal, io, input({ pauseRequestWire: wire }), intent()),
            ).toEqual({ status: "not_started", code: "INVALID_INPUT" });
            zero(journal, io);
        },
    );
    it.each(["", "{", "null", "[]", "0", "{}", '{"taskId":"42"}', '{"taskId":43}'])(
        "rejects malformed or mismatched inner identity: %s",
        async (wire) => {
            const journal = makeJournal();
            const io = makeIo();
            expect(
                await coordinateRssPause(journal, io, input({ pauseRequestWire: wire }), intent()),
            ).toEqual({ status: "not_started", code: "INVALID_INPUT" });
            zero(journal, io);
        },
    );
    it("rejects both code-unit and multibyte UTF8 overflow before claim", async () => {
        for (const wire of [
            " ".repeat(65_537),
            JSON.stringify({ taskId: 42, expectedTask: { name: "é".repeat(32_768) } }),
        ]) {
            const journal = makeJournal();
            const io = makeIo();
            expect(
                await coordinateRssPause(journal, io, input({ pauseRequestWire: wire }), intent()),
            ).toEqual({ status: "not_started", code: "INVALID_INPUT" });
            zero(journal, io);
        }
    });
    it("rejects an unpaired surrogate rather than hash a replacement byte sequence", async () => {
        const journal = makeJournal();
        const io = makeIo();
        const wire = JSON.stringify(pauseRequest()).replace("SYNTHETIC_PRIVATE_TASK", "\ud800");
        expect(
            await coordinateRssPause(journal, io, input({ pauseRequestWire: wire }), intent()),
        ).toEqual({ status: "not_started", code: "INVALID_INPUT" });
        zero(journal, io);
    });
    it("binds the complete original 65536-byte wire without normalizing whitespace", async () => {
        const original = JSON.stringify(pauseRequest());
        const wire = original + " ".repeat(65_536 - original.length);
        const journal = makeJournal();
        const io = makeIo();
        expect(
            await coordinateRssPause(journal, io, input({ pauseRequestWire: wire }), intent()),
        ).toEqual({ status: "recorded", result: { status: "handler_ack_and_disabled_observed" } });
        const stored = journal.claim.mock.calls[0][0];
        expect(stored.requestDigest).toBe(createHash("sha256").update(wire, "utf8").digest("hex"));
        expect(stored).not.toHaveProperty("pauseRequestWire");
        expect(JSON.stringify(stored)).not.toContain("SYNTHETIC_PRIVATE");
    });
    it("records a lower-level invalid snapshot without bypassing TD-025 validation", async () => {
        const journal = makeJournal();
        const io = makeIo();
        expect(
            await coordinateRssPause(
                journal,
                io,
                input({ pauseRequestWire: '{"taskId":42}' }),
                intent(),
            ),
        ).toEqual({
            status: "recorded",
            result: { status: "not_attempted", code: "INVALID_INPUT" },
        });
        expect(journal.claim).toHaveBeenCalledTimes(1);
        expect(journal.complete).toHaveBeenCalledTimes(1);
        noNas(io);
    });
});

describe("committed ownership and historical replay", () => {
    it("does not invoke I/O before the claim promise confirms commit", async () => {
        const journal = makeJournal();
        const io = makeIo();
        let release!: (value: { kind: "claimed"; claimToken: string }) => void;
        journal.claim.mockImplementationOnce(
            () =>
                new Promise((done) => {
                    release = done;
                }),
        );
        const pending = coordinateRssPause(journal, io, input(), intent());
        noNas(io);
        expect(journal.complete).not.toHaveBeenCalled();
        release({ kind: "claimed", claimToken: token });
        expect(await pending).toEqual({
            status: "recorded",
            result: { status: "handler_ack_and_disabled_observed" },
        });
        expect(io.list).toHaveBeenCalledTimes(2);
        expect(io.postJson).toHaveBeenCalledTimes(1);
        expect(journal.complete).toHaveBeenCalledExactlyOnceWith(
            journal.claim.mock.calls[0][0],
            token,
            { status: "handler_ack_and_disabled_observed" },
        );
    });
    it("fixes metadata, wire, intent and all methods before awaiting claim", async () => {
        const journal = makeJournal();
        const io = makeIo();
        let release!: (value: { kind: "claimed"; claimToken: string }) => void;
        journal.claim.mockImplementationOnce(
            () =>
                new Promise((done) => {
                    release = done;
                }),
        );
        const originalComplete = journal.complete;
        const originalList = io.list;
        const originalPost = io.postJson;
        const value = input();
        const permission = intent();
        const pending = coordinateRssPause(journal, io, value, permission);
        value.operationKey = "d".repeat(64);
        value.remoteTaskId = 0;
        value.pauseRequestWire = "{}";
        permission.allowPauseForThisCall = false;
        journal.complete = vi.fn().mockResolvedValue(false);
        io.list = vi.fn().mockRejectedValue(new Error("SYNTHETIC_CHANGED_LIST"));
        io.postJson = vi.fn().mockRejectedValue(new Error("SYNTHETIC_CHANGED_POST"));
        release({ kind: "claimed", claimToken: token });
        expect(await pending).toEqual({
            status: "recorded",
            result: { status: "handler_ack_and_disabled_observed" },
        });
        expect(originalComplete).toHaveBeenCalledTimes(1);
        expect(originalList).toHaveBeenCalledTimes(2);
        expect(originalPost).toHaveBeenCalledTimes(1);
        expect(journal.complete).not.toHaveBeenCalled();
        expect(io.list).not.toHaveBeenCalled();
        expect(io.postJson).not.toHaveBeenCalled();
        expect(originalComplete.mock.calls[0][0]).toMatchObject({
            operationKey: "a".repeat(64),
            remoteTaskId: 42,
        });
        expect(Object.isFrozen(originalComplete.mock.calls[0][0])).toBe(true);
    });
    it.each([
        { status: "started" },
        { status: "not_attempted", code: "PRE_READ_FAILED" },
        { status: "disabled_observed_without_post" },
        { status: "handler_ack_and_disabled_observed" },
        { status: "uncertain", phase: "post", code: "POST_EXCEPTION" },
        { status: "uncertain", phase: "unknown", code: "ADAPTER_EXCEPTION" },
    ] as RssPauseHistory[])(
        "labels any existing record historical, not current state: %j",
        async (record) => {
            const journal = makeJournal();
            const io = makeIo();
            journal.claim.mockResolvedValue({ kind: "replay", record });
            expect(await coordinateRssPause(journal, io, input(), intent())).toEqual({
                status: "historical_replay",
                record,
            });
            noNas(io);
            expect(journal.complete).not.toHaveBeenCalled();
        },
    );
    it.each([
        ["key-mismatch", "OPERATION_KEY_MISMATCH"],
        ["target-held", "TARGET_HELD"],
        ["unavailable", "JOURNAL_UNAVAILABLE"],
    ] as const)("does not execute a %s result", async (kind, code) => {
        const journal = makeJournal();
        const io = makeIo();
        journal.claim.mockResolvedValue({ kind });
        expect(await coordinateRssPause(journal, io, input(), intent())).toEqual({
            status: "not_started",
            code,
        });
        noNas(io);
        expect(journal.complete).not.toHaveBeenCalled();
    });
    it.each([
        null,
        {},
        { kind: "claimed", claimToken: "bad" },
        { kind: "claimed" },
        { kind: "replay", record: { status: "uncertain", phase: "post", code: "READBACK_FAILED" } },
    ])("does not execute an invalid storage receipt: %j", async (receipt) => {
        const journal = makeJournal();
        const io = makeIo();
        journal.claim.mockResolvedValue(receipt as never);
        expect(await coordinateRssPause(journal, io, input(), intent())).toEqual({
            status: "storage_uncertain",
            phase: "claim",
        });
        noNas(io);
        expect(journal.complete).not.toHaveBeenCalled();
    });
    it("does not inspect a claim rejection or infer that no record committed", async () => {
        const journal = makeJournal();
        const io = makeIo();
        const error = poison();
        journal.claim.mockRejectedValue(error.value);
        expect(await coordinateRssPause(journal, io, input(), intent())).toEqual({
            status: "storage_uncertain",
            phase: "claim",
        });
        noNas(io);
        expect(journal.complete).not.toHaveBeenCalled();
        expect(error.touched).not.toHaveBeenCalled();
    });
});

describe("actual adapter outcomes and completion uncertainty", () => {
    it.each([
        ["missing", listing([]), "TARGET_NOT_UNIQUE"],
        ["unsupported", listing([rawTask({ uses: "R" })]), "TARGET_UNSUPPORTED"],
        ["changed", listing([rawTask({ name: "CHANGED" })]), "SNAPSHOT_MISMATCH"],
        ["failed-list", { code: 1 }, "PRE_READ_FAILED"],
    ])("records real TD-025 precheck %s", async (_label, body, code) => {
        const journal = makeJournal();
        const io = makeIo();
        io.list.mockReset().mockResolvedValue(body);
        expect(await coordinateRssPause(journal, io, input(), intent())).toEqual({
            status: "recorded",
            result: { status: "not_attempted", code },
        });
        expect(io.postJson).not.toHaveBeenCalled();
        expect(journal.complete).toHaveBeenCalledTimes(1);
    });
    it("records a matching disabled observation without POST", async () => {
        const journal = makeJournal();
        const io = makeIo();
        io.list.mockReset().mockResolvedValue(listing([rawTask({ state: false })]));
        const wire = JSON.stringify(pauseRequest({ state: false }));
        expect(
            await coordinateRssPause(journal, io, input({ pauseRequestWire: wire }), intent()),
        ).toEqual({ status: "recorded", result: { status: "disabled_observed_without_post" } });
        expect(io.postJson).not.toHaveBeenCalled();
        expect(journal.complete).toHaveBeenCalledTimes(1);
    });
    it.each(["post-exception", "bad-ack", "readback-exception", "readback-drift"])(
        "records %s with no retry or compensation",
        async (kind) => {
            const journal = makeJournal();
            const io = makeIo();
            if (kind === "post-exception")
                io.postJson.mockRejectedValue(new Error("SYNTHETIC_PRIVATE_POST"));
            if (kind === "bad-ack") io.postJson.mockResolvedValue({ code: "0" });
            if (kind === "readback-exception")
                io.list
                    .mockReset()
                    .mockResolvedValueOnce(listing())
                    .mockRejectedValueOnce(new Error("SYNTHETIC_PRIVATE_READ"));
            if (kind === "readback-drift")
                io.list
                    .mockReset()
                    .mockResolvedValueOnce(listing())
                    .mockResolvedValueOnce(listing([rawTask({ state: false, name: "CHANGED" })]));
            const result = await coordinateRssPause(journal, io, input(), intent());
            const codes = {
                "post-exception": "POST_EXCEPTION",
                "bad-ack": "ACK_UNACCEPTED",
                "readback-exception": "READBACK_FAILED",
                "readback-drift": "READBACK_MISMATCH",
            };
            expect(result).toEqual({
                status: "recorded",
                result: {
                    status: "uncertain",
                    phase: kind.startsWith("readback") ? "readback" : "post",
                    code: codes[kind as keyof typeof codes],
                },
            });
            expect(io.postJson).toHaveBeenCalledTimes(1);
            expect(journal.complete).toHaveBeenCalledTimes(1);
        },
    );
    it.each([false, undefined, null, 1, "true"].map((value) => [value]))(
        "requires completion CAS to confirm strict true: %j",
        async (value) => {
            const journal = makeJournal();
            const io = makeIo();
            journal.complete.mockResolvedValue(value as boolean);
            expect(await coordinateRssPause(journal, io, input(), intent())).toEqual({
                status: "storage_uncertain",
                phase: "completion",
            });
            expect(io.postJson).toHaveBeenCalledTimes(1);
            expect(journal.claim).toHaveBeenCalledTimes(1);
            expect(journal.complete).toHaveBeenCalledTimes(1);
        },
    );
    it("does not expose an outcome as persisted when completion rejected", async () => {
        const journal = makeJournal();
        const io = makeIo();
        const error = poison();
        journal.complete.mockRejectedValue(error.value);
        const result = await coordinateRssPause(journal, io, input(), intent());
        expect(result).toEqual({ status: "storage_uncertain", phase: "completion" });
        expect(result).not.toHaveProperty("result");
        expect(io.postJson).toHaveBeenCalledTimes(1);
        expect(error.touched).not.toHaveBeenCalled();
    });
    it("seals an unexpected adapter throw as unknown without mocking the adapter", async () => {
        const journal = makeJournal();
        const io = makeIo();
        const value = input();
        const touched = vi.fn(() => {
            throw new Error("SYNTHETIC_PRIVATE_ACCESS");
        });
        const error = new Error("SYNTHETIC_PRIVATE_ADAPTER");
        void error.stack;
        Object.defineProperties(error, {
            message: { get: touched },
            stack: { get: touched },
            code: { get: touched },
        });
        const stringify = vi.spyOn(JSON, "stringify").mockImplementationOnce(() => {
            throw error;
        });
        let result;
        try {
            result = await coordinateRssPause(journal, io, value, intent());
        } finally {
            stringify.mockRestore();
        }
        expect(result).toEqual({
            status: "recorded",
            result: { status: "uncertain", phase: "unknown", code: "ADAPTER_EXCEPTION" },
        });
        expect(io.postJson).not.toHaveBeenCalled();
        expect(journal.complete).toHaveBeenCalledTimes(1);
        expect(touched).not.toHaveBeenCalled();
    });
    it("returns no identity, credentials, token or execution-authority fields", async () => {
        const result = await coordinateRssPause(makeJournal(), makeIo(), input(), intent());
        const text = JSON.stringify(result);
        for (const marker of [
            "SYNTHETIC_PRIVATE",
            "operationKey",
            "connectionNamespace",
            "requestDigest",
            "claimToken",
            "remoteTaskId",
            "authorized",
            "remoteVerified",
            "executionAllowed",
            "cause",
        ])
            expect(text).not.toContain(marker);
        expect(text).not.toContain(token);
    });
});
