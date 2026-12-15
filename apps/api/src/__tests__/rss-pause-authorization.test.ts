import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    pauseNasRssTask,
    type NasRssPauseIntent,
    type NasRssPauseIo,
} from "../services/rss-nas-pause.js";
import { coordinateRssPause } from "../services/rss-pause-coordinator.js";
import { coordinateNasRssPause } from "../services/rss-nas-pause-transport.js";
import { snapshotNasRssTask } from "../services/rss-nas-task-snapshot.js";
import type { RssPauseJournal } from "../services/rss-pause-record.js";

const start = Date.parse("2026-10-29T00:00:00Z");
const raw = (state = true) => ({
    id: 42,
    name: "synthetic",
    address: ["https://rss.example.test/feed"],
    parser: [7],
    interval: "30",
    uses: "D",
    uses_text: "下载",
    state,
    proxy: false,
    include: "",
    exclude: "",
    filter: "1000",
    filter_name: "默认",
    download_setting: 1,
    save_path: "/synthetic",
    recognization: "Y",
    over_edition: 0,
    sites: null,
    filter_args: null,
    counter: "1",
    update_time: "2026-10-29",
});
function request() {
    const snapshot = snapshotNasRssTask(raw());
    return {
        taskId: 42,
        expectedTask: snapshot.task,
        expectedConfigurationDigest: snapshot.configurationDigest,
    };
}
const input = () => ({
    userId: 1,
    operationKey: "a".repeat(64),
    connectionNamespace: "b".repeat(64),
    connectionGeneration: 1,
    remoteTaskId: 42,
    pauseRequestWire: JSON.stringify(request()),
});
const intent = (): NasRssPauseIntent => ({
    allowPauseForThisCall: true,
    acceptGlobalSchedulerRebuild: true,
    authorizationWindow: { notBefore: start, expiresAt: start + 120_000 },
});
const notAttempted = { status: "not_attempted", code: "PAUSE_NOT_OPTED_IN" };
function io() {
    return {
        list: vi
            .fn<NasRssPauseIo["list"]>()
            .mockResolvedValueOnce({ code: 0, data: { tasks: [raw()], parsers: [] } })
            .mockResolvedValueOnce({ code: 0, data: { tasks: [raw(false)], parsers: [] } }),
        postJson: vi.fn<NasRssPauseIo["postJson"]>().mockResolvedValue({ code: 0, msg: "" }),
    };
}
function journal() {
    return {
        claim: vi.fn<RssPauseJournal["claim"]>().mockResolvedValue({
            kind: "claimed",
            claimToken: "00000000-0000-4000-8000-000000000032",
        }),
        complete: vi.fn<RssPauseJournal["complete"]>().mockResolvedValue(true),
    };
}
beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start + 119_999);
    vi.stubEnv("RSS_NAS_ALLOWED_ORIGINS", "https://nas.example.test");
    vi.stubGlobal(
        "fetch",
        vi.fn(() => {
            throw new Error("NETWORK_FORBIDDEN");
        }),
    );
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

describe("in-process pause authorization revocation", () => {
    const credentials = { origin: "https://nas.example.test", sessionCookie: "session=SYNTHETIC" };

    it.each([null, {}, { aborted: false }, Object.create(AbortSignal.prototype)])(
        "rejects malformed signals %# before claim or IO in every layer",
        async (signal) => {
            const adapter = io();
            const store = journal();
            const invalid = { ...intent(), authorizationSignal: signal } as NasRssPauseIntent;
            expect(await pauseNasRssTask(adapter, request(), invalid)).toEqual({
                status: "not_attempted",
                code: "INVALID_INPUT",
            });
            expect(await coordinateRssPause(store, adapter, input(), invalid)).toEqual({
                status: "not_started",
                code: "INVALID_INPUT",
            });
            expect(await coordinateNasRssPause(store, credentials, input(), invalid)).toEqual({
                status: "not_started",
                code: "INVALID_INPUT",
            });
            expect(store.claim).not.toHaveBeenCalled();
            expect(adapter.list).not.toHaveBeenCalled();
            expect(adapter.postJson).not.toHaveBeenCalled();
            expect(fetch).not.toHaveBeenCalled();
        },
    );

    it.each([false, true])(
        "blocks revoked authorization before IO with window=%s",
        async (withWindow) => {
            const controller = new AbortController();
            controller.abort();
            const adapter = io();
            const fixed = { ...intent(), authorizationSignal: controller.signal };
            if (!withWindow) fixed.authorizationWindow = undefined;
            expect(await pauseNasRssTask(adapter, request(), fixed)).toEqual(notAttempted);
            expect(adapter.list).not.toHaveBeenCalled();
            expect(adapter.postJson).not.toHaveBeenCalled();
        },
    );

    it("keeps the captured signal when callers replace it during pre-read", async () => {
        const controller = new AbortController();
        const fixed = { ...intent(), authorizationSignal: controller.signal };
        const adapter = io();
        adapter.list.mockReset().mockImplementationOnce(async () => {
            fixed.authorizationSignal = new AbortController().signal;
            controller.abort();
            return { code: 0, data: { tasks: [raw()], parsers: [] } };
        });
        expect(await pauseNasRssTask(adapter, request(), fixed)).toEqual(notAttempted);
        expect(adapter.postJson).not.toHaveBeenCalled();
    });

    it("does not cancel readback for an already dispatched command", async () => {
        const controller = new AbortController();
        const adapter = io();
        adapter.postJson.mockImplementationOnce(async () => {
            controller.abort();
            return { code: 0, msg: "" };
        });
        expect(
            await pauseNasRssTask(adapter, request(), {
                ...intent(),
                authorizationSignal: controller.signal,
            }),
        ).toEqual({ status: "handler_ack_and_disabled_observed" });
        expect(adapter.list).toHaveBeenCalledTimes(2);
        expect(adapter.postJson).toHaveBeenCalledOnce();
    });

    it.each(["claim", "pre-read", "post"])(
        "preserves revocation through HTTP composition at %s",
        async (phase) => {
            const controller = new AbortController();
            const fixed = { ...intent(), authorizationSignal: controller.signal };
            const store = journal();
            const revoke = () => {
                fixed.authorizationSignal = new AbortController().signal;
                controller.abort();
            };
            if (phase === "claim")
                store.claim.mockImplementationOnce(async () => {
                    revoke();
                    return { kind: "claimed", claimToken: "00000000-0000-4000-8000-000000000032" };
                });
            let enabled = true;
            const commands: string[] = [];
            vi.mocked(fetch).mockImplementation(async (url, init) => {
                expect(url).toBe(`${credentials.origin}/do`);
                const { cmd } = JSON.parse(String(init?.body));
                commands.push(cmd);
                let body: unknown;
                if (cmd === "get_userrss_task") {
                    if (phase === "pre-read") revoke();
                    body = { code: 0, detail: raw(enabled) };
                } else {
                    expect(cmd).toBe("check_userrss_task");
                    if (phase === "post") revoke();
                    enabled = false;
                    body = { code: 0, msg: "" };
                }
                const response = new Response(JSON.stringify(body));
                Object.defineProperty(response, "url", { value: `${credentials.origin}/do` });
                return response;
            });
            const outcome =
                phase === "post" ? { status: "handler_ack_and_disabled_observed" } : notAttempted;
            expect(await coordinateNasRssPause(store, credentials, input(), fixed)).toEqual({
                status: "recorded",
                result: outcome,
            });
            expect(commands).toEqual(
                phase === "claim"
                    ? []
                    : phase === "pre-read"
                      ? ["get_userrss_task"]
                      : ["get_userrss_task", "check_userrss_task", "get_userrss_task"],
            );
            expect(store.complete).toHaveBeenCalledOnce();
            expect(store.complete.mock.calls[0][0].operationKey).toBe(input().operationKey);
            expect(store.complete.mock.calls[0][2]).toEqual(outcome);
        },
    );

    it("returns historical replay without reissuing IO after revocation", async () => {
        const controller = new AbortController();
        controller.abort();
        const store = journal();
        const adapter = io();
        store.claim.mockResolvedValueOnce({ kind: "replay", record: { status: "started" } });
        expect(
            await coordinateRssPause(store, adapter, input(), {
                ...intent(),
                authorizationSignal: controller.signal,
            }),
        ).toEqual({ status: "historical_replay", record: { status: "started" } });
        expect(adapter.list).not.toHaveBeenCalled();
        expect(adapter.postJson).not.toHaveBeenCalled();
        expect(store.complete).not.toHaveBeenCalled();
    });
});

describe("fixed pause authorization window at actual action boundaries", () => {
    it.each([
        null,
        {},
        { notBefore: start },
        { notBefore: "0", expiresAt: start + 1 },
        { notBefore: -1, expiresAt: start + 1 },
        { notBefore: start, expiresAt: start },
        { notBefore: start, expiresAt: start - 1 },
        { notBefore: NaN, expiresAt: start + 1 },
        { notBefore: start, expiresAt: Infinity },
        { notBefore: start, expiresAt: 0.5 },
        { notBefore: start, expiresAt: start + 1, extra: true },
    ])("rejects malformed window %# before IO and before claim", async (window) => {
        const adapter = io();
        const store = journal();
        const invalid = { ...intent(), authorizationWindow: window } as NasRssPauseIntent;
        expect(await pauseNasRssTask(adapter, request(), invalid)).toEqual({
            status: "not_attempted",
            code: "INVALID_INPUT",
        });
        expect(await coordinateRssPause(store, adapter, input(), invalid)).toEqual({
            status: "not_started",
            code: "INVALID_INPUT",
        });
        expect(adapter.list).not.toHaveBeenCalled();
        expect(adapter.postJson).not.toHaveBeenCalled();
        expect(store.claim).not.toHaveBeenCalled();
    });
    it.each([-1, 120_000, 120_001])(
        "rejects no-longer-current authorization at offset %s with zero IO",
        async (offset) => {
            vi.setSystemTime(start + offset);
            const adapter = io();
            expect(await pauseNasRssTask(adapter, request(), intent())).toEqual(notAttempted);
            expect(adapter.list).not.toHaveBeenCalled();
            expect(adapter.postJson).not.toHaveBeenCalled();
        },
    );
    it.each([-1, 120_000])(
        "rechecks after pre-read moves the clock to offset %s",
        async (offset) => {
            const adapter = io();
            adapter.list.mockReset().mockImplementationOnce(async () => {
                vi.setSystemTime(start + offset);
                return { code: 0, data: { tasks: [raw()], parsers: [] } };
            });
            expect(await pauseNasRssTask(adapter, request(), intent())).toEqual(notAttempted);
            expect(adapter.list).toHaveBeenCalledOnce();
            expect(adapter.postJson).not.toHaveBeenCalled();
        },
    );
    it("does not extend the window by mutating the caller's object while reading", async () => {
        const fixedIntent = intent();
        const adapter = io();
        adapter.list.mockReset().mockImplementationOnce(async () => {
            fixedIntent.authorizationWindow!.expiresAt += 60_000;
            vi.setSystemTime(start + 120_000);
            return { code: 0, data: { tasks: [raw()], parsers: [] } };
        });
        expect(await pauseNasRssTask(adapter, request(), fixedIntent)).toEqual(notAttempted);
        expect(adapter.postJson).not.toHaveBeenCalled();
    });
    it("still reads back a command dispatched before expiration", async () => {
        const adapter = io();
        adapter.postJson.mockImplementationOnce(async () => {
            vi.setSystemTime(start + 120_001);
            return { code: 0, msg: "" };
        });
        expect(await pauseNasRssTask(adapter, request(), intent())).toEqual({
            status: "handler_ack_and_disabled_observed",
        });
        expect(adapter.postJson).toHaveBeenCalledOnce();
        expect(adapter.list).toHaveBeenCalledTimes(2);
    });
    it.each([false, true])(
        "records expiry after claim without IO, despite caller mutation=%s",
        async (mutate) => {
            const fixedIntent = intent();
            const adapter = io();
            const store = journal();
            const fixedInput = input();
            store.claim.mockImplementationOnce(async () => {
                if (mutate) fixedIntent.authorizationWindow!.expiresAt += 60_000;
                vi.setSystemTime(start + 120_000);
                return { kind: "claimed", claimToken: "00000000-0000-4000-8000-000000000032" };
            });
            expect(await coordinateRssPause(store, adapter, fixedInput, fixedIntent)).toEqual({
                status: "recorded",
                result: notAttempted,
            });
            expect(adapter.list).not.toHaveBeenCalled();
            expect(adapter.postJson).not.toHaveBeenCalled();
            expect(store.complete).toHaveBeenCalledOnce();
            expect(store.complete.mock.calls[0][0].operationKey).toBe(fixedInput.operationKey);
            expect(store.complete.mock.calls[0][2]).toEqual(notAttempted);
        },
    );
    it("historical replay does not become a new write when authorization expired", async () => {
        const adapter = io();
        const store = journal();
        vi.setSystemTime(start + 120_000);
        store.claim.mockResolvedValueOnce({ kind: "replay", record: { status: "started" } });
        expect(await coordinateRssPause(store, adapter, input(), intent())).toEqual({
            status: "historical_replay",
            record: { status: "started" },
        });
        expect(adapter.list).not.toHaveBeenCalled();
        expect(adapter.postJson).not.toHaveBeenCalled();
        expect(store.complete).not.toHaveBeenCalled();
    });
});
