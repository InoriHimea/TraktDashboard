import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    coordinateNasRssPause,
    readNasRssPauseRequest,
} from "../services/rss-nas-pause-transport.js";
import { snapshotNasRssTask } from "../services/rss-nas-task-snapshot.js";
import type { NasRssPauseIntent } from "../services/rss-nas-pause.js";
import type { RssPauseJournal } from "../services/rss-pause-record.js";

const origin = "https://nas.example.test";
const rawTask = (over: Record<string, unknown> = {}) => ({
    id: 42,
    name: "SYNTHETIC_PRIVATE_TASK",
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
    update_time: "2026-10-27",
    ...over,
});
const credentials = () => ({ origin, sessionCookie: "session=SYNTHETIC_PRIVATE_COOKIE" });
const request = (over: Record<string, unknown> = {}) => {
    const snapshot = snapshotNasRssTask(rawTask(over));
    return {
        taskId: 42,
        expectedTask: snapshot.task,
        expectedConfigurationDigest: snapshot.configurationDigest,
    };
};
const input = (over: Record<string, unknown> = {}) => ({
    userId: 1,
    operationKey: "a".repeat(64),
    connectionNamespace: "b".repeat(64),
    connectionGeneration: 1,
    remoteTaskId: 42,
    pauseRequestWire: JSON.stringify(request()),
    ...over,
});
const intent = (): NasRssPauseIntent => ({
    allowPauseForThisCall: true,
    acceptGlobalSchedulerRebuild: true,
});
const journal = () => ({
    claim: vi
        .fn<RssPauseJournal["claim"]>()
        .mockResolvedValue({ kind: "claimed", claimToken: "00000000-0000-4000-8000-000000000031" }),
    complete: vi.fn<RssPauseJournal["complete"]>().mockResolvedValue(true),
});
const reply = (
    body: ConstructorParameters<typeof Response>[0],
    status = 200,
    headers: ConstructorParameters<typeof Headers>[0] = {},
) => {
    const response = new Response(body, { status, headers });
    Object.defineProperty(response, "url", { value: `${origin}/do` });
    return response;
};
const detail = (over: Record<string, unknown> = {}) =>
    reply(JSON.stringify({ code: 0, detail: rawTask(over) }));
const fetchMock = vi.fn<typeof fetch>();
const happy = () =>
    fetchMock
        .mockResolvedValueOnce(detail())
        .mockResolvedValueOnce(reply('{"code":0,"msg":""}'))
        .mockResolvedValueOnce(detail({ state: false, counter: "2", update_time: "later" }));

beforeEach(() => {
    vi.stubEnv("RSS_NAS_ALLOWED_ORIGINS", origin);
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset().mockRejectedValue(new Error("UNEXPECTED_HTTP"));
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

describe("explicit single-task reads", () => {
    it("reads only the named task and keeps cookies separate from API tokens", async () => {
        fetchMock.mockResolvedValueOnce(detail());
        const result = await readNasRssPauseRequest(
            { ...credentials(), readToken: "MUST_NOT_FORWARD" } as ReturnType<typeof credentials>,
            42,
        );
        expect(result).toEqual(request());
        expect(fetchMock).toHaveBeenCalledOnce();
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe(`${origin}/do`);
        expect(init).toMatchObject({
            method: "POST",
            redirect: "error",
            credentials: "omit",
            headers: {
                Cookie: credentials().sessionCookie,
                "Content-Type": "application/json",
                "Cache-Control": "no-store",
            },
        });
        expect(init?.headers).not.toHaveProperty("Authorization");
        expect(JSON.parse(init!.body as string)).toEqual({
            cmd: "get_userrss_task",
            data: { id: 42 },
        });
    });
    it.each([0, -1, 1.5, 2_147_483_648, NaN, "42", null])(
        "rejects invalid identity before HTTP",
        async (id) => {
            await expect(readNasRssPauseRequest(credentials(), id as number)).rejects.toThrow(
                "NAS任务编号无效",
            );
            expect(fetchMock).not.toHaveBeenCalled();
        },
    );
    it.each([
        { sessionCookie: "" },
        { sessionCookie: "   " },
        { sessionCookie: "x\r\nInjected: y" },
        { sessionCookie: "x".repeat(8193) },
        { sessionCookie: "secret\u0000" },
        { origin: "https://other.example.test" },
        { origin: `${origin}/path` },
        { origin: "https://user:secret@nas.example.test" },
        { origin: `${origin}?key=secret` },
    ])("rejects bad credentials/origin without exposing them", async (over) => {
        await expect(readNasRssPauseRequest({ ...credentials(), ...over }, 42)).rejects.toThrow(
            /^NAS会话或允许的地址无效$/,
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it.each([
        { code: 403, detail: rawTask() },
        { code: "0", detail: rawTask() },
        { code: 0, detail: rawTask({ id: 43 }) },
        { code: 0, data: rawTask() },
        { code: 0, detail: null },
        { code: 0, detail: rawTask({ state: "true" }) },
        { code: 0, detail: rawTask({ newUnknownConfig: true }) },
    ])("rejects business errors and unsupported detail responses", async (body) => {
        fetchMock.mockResolvedValueOnce(reply(JSON.stringify(body)));
        await expect(readNasRssPauseRequest(credentials(), 42)).rejects.toThrow(
            /^NAS单任务详情不可确认$/,
        );
        expect(fetchMock).toHaveBeenCalledOnce();
    });
});

describe("HTTP composition through the existing durable coordinator", () => {
    it("claims before network, sends JSON once, reads back and records", async () => {
        const j = journal();
        const value = input();
        happy();
        j.claim.mockImplementation(async () => {
            expect(fetchMock).not.toHaveBeenCalled();
            return { kind: "claimed", claimToken: "00000000-0000-4000-8000-000000000031" };
        });
        const result = await coordinateNasRssPause(j, credentials(), value, intent());
        expect(result).toEqual({
            status: "recorded",
            result: { status: "handler_ack_and_disabled_observed" },
        });
        expect(fetchMock).toHaveBeenCalledTimes(3);
        const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(init!.body as string));
        expect(bodies).toEqual([
            { cmd: "get_userrss_task", data: { id: 42 } },
            { cmd: "check_userrss_task", data: { ids: [42], flag: "disable" } },
            { cmd: "get_userrss_task", data: { id: 42 } },
        ]);
        for (const [url, init] of fetchMock.mock.calls) {
            expect(url).toBe(`${origin}/do`);
            expect(init!.headers).not.toHaveProperty("Authorization");
        }
        expect(j.claim.mock.calls[0][0].requestDigest).toBe(
            createHash("sha256").update(value.pauseRequestWire).digest("hex"),
        );
        expect(JSON.stringify(j.claim.mock.calls)).not.toContain("SYNTHETIC_PRIVATE");
        expect(j.complete).toHaveBeenCalledWith(j.claim.mock.calls[0][0], expect.any(String), {
            status: "handler_ack_and_disabled_observed",
        });
        expect(JSON.stringify(result)).not.toContain("SYNTHETIC_PRIVATE");
    });
    it("does not inspect credentials, journal or input while off", async () => {
        const touched = vi.fn(() => {
            throw new Error("MUST_NOT_INSPECT");
        });
        const poisoned = new Proxy({}, { get: touched });
        expect(
            await coordinateNasRssPause(
                poisoned as RssPauseJournal,
                poisoned as ReturnType<typeof credentials>,
                poisoned,
            ),
        ).toEqual({ status: "not_started", code: "PAUSE_NOT_OPTED_IN" });
        expect(touched).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it("requires explicit scheduler impact acceptance", async () => {
        const j = journal();
        expect(
            await coordinateNasRssPause(j, credentials(), input(), { allowPauseForThisCall: true }),
        ).toEqual({ status: "not_started", code: "SCHEDULER_REBUILD_NOT_ACCEPTED" });
        expect(j.claim).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it.each([
        { kind: "replay", record: { status: "started" } },
        { kind: "replay", record: { status: "handler_ack_and_disabled_observed" } },
        { kind: "target-held" },
        { kind: "key-mismatch" },
        { kind: "unavailable" },
    ])("does not touch NAS when the journal cannot claim", async (receipt) => {
        const j = journal();
        j.claim.mockResolvedValue(receipt as Awaited<ReturnType<RssPauseJournal["claim"]>>);
        await coordinateNasRssPause(j, credentials(), input(), intent());
        expect(fetchMock).not.toHaveBeenCalled();
        expect(j.complete).not.toHaveBeenCalled();
    });
    it("returns a storage failure without HTTP when claim throws", async () => {
        const j = journal();
        j.claim.mockRejectedValue(new Error("PRIVATE_DB_MESSAGE"));
        expect(await coordinateNasRssPause(j, credentials(), input(), intent())).toEqual({
            status: "storage_uncertain",
            phase: "claim",
        });
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it.each([
        { pauseRequestWire: "invalid" },
        { remoteTaskId: 99 },
        { userId: 0 },
        { unexpected: "extra" },
        { connectionGeneration: 0 },
        {
            pauseRequestWire: JSON.stringify({
                ...request(),
                expectedConfigurationDigest: undefined,
            }),
        },
        { pauseRequestWire: JSON.stringify({ ...request(), expectedConfigurationDigest: "bad" }) },
        { pauseRequestWire: "x".repeat(65_537) },
    ])("rejects invalid binding before any request", async (over) => {
        const j = journal();
        expect(await coordinateNasRssPause(j, credentials(), input(over), intent())).toEqual({
            status: "not_started",
            code: "INVALID_INPUT",
        });
        expect(j.claim).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it("treats disabled as an observation and sends no mutation", async () => {
        const j = journal();
        fetchMock.mockResolvedValueOnce(detail({ state: false }));
        const value = input({ pauseRequestWire: JSON.stringify(request({ state: false })) });
        expect(await coordinateNasRssPause(j, credentials(), value, intent())).toEqual({
            status: "recorded",
            result: { status: "disabled_observed_without_post" },
        });
        expect(fetchMock).toHaveBeenCalledOnce();
    });
    it("does not silently accept a stale enabled state", async () => {
        fetchMock.mockResolvedValueOnce(detail({ state: false }));
        expect(
            await coordinateNasRssPause(journal(), credentials(), input(), intent()),
        ).toMatchObject({ result: { status: "not_attempted", code: "SNAPSHOT_MISMATCH" } });
        expect(fetchMock).toHaveBeenCalledOnce();
    });
    it.each([
        { recognization: "N" },
        { over_edition: 1 },
        { sites: { rss_sites: [3] } },
        { filter_args: { team: "changed" } },
        { filter_name: "changed" },
        { uses_text: "changed" },
    ])("checks formerly omitted configuration before POST and on readback", async (change) => {
        fetchMock.mockResolvedValueOnce(detail(change));
        expect(
            await coordinateNasRssPause(journal(), credentials(), input(), intent()),
        ).toMatchObject({ result: { status: "not_attempted", code: "SNAPSHOT_MISMATCH" } });
        expect(fetchMock).toHaveBeenCalledOnce();
        fetchMock.mockClear();
        fetchMock
            .mockResolvedValueOnce(detail())
            .mockResolvedValueOnce(reply('{"code":0,"msg":""}'))
            .mockResolvedValueOnce(detail({ state: false, ...change }));
        expect(
            await coordinateNasRssPause(journal(), credentials(), input(), intent()),
        ).toMatchObject({
            result: { status: "uncertain", phase: "readback", code: "READBACK_MISMATCH" },
        });
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });
    it.each([
        '{"code":"0","msg":""}',
        '{"code":0}',
        '{"code":0,"msg":"","extra":1}',
        '{"code":1,"code":0,"msg":""}',
        '{"code":0,"msg":"bad","msg":""}',
        '{"code":0.0,"msg":""}',
        '{"code":0,"msg":null}',
        "<html>Login</html>",
    ])("rejects ambiguous ACK wire without readback or retry", async (ack) => {
        fetchMock.mockResolvedValueOnce(detail()).mockResolvedValueOnce(reply(ack));
        expect(
            await coordinateNasRssPause(journal(), credentials(), input(), intent()),
        ).toMatchObject({ result: { status: "uncertain", phase: "post", code: "ACK_UNACCEPTED" } });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    it.each(
        [0x0b, 0x0c, 0xa0, 0x2028, 0x2029]
            .map((code) => String.fromCodePoint(code))
            .flatMap((space) => [
                `${space}{"code":0,"msg":""}`,
                `{"code":0,${space}"msg":""}`,
                `{"code":0,"msg":""}${space}`,
            ]),
    )("rejects non-JSON ACK whitespace case %# without readback", async (ack) => {
        const j = journal();
        fetchMock.mockResolvedValueOnce(detail()).mockResolvedValueOnce(reply(ack));
        expect(await coordinateNasRssPause(j, credentials(), input(), intent())).toMatchObject({
            result: { status: "uncertain", phase: "post", code: "ACK_UNACCEPTED" },
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(j.complete.mock.calls[0][2]).toEqual({
            status: "uncertain",
            phase: "post",
            code: "ACK_UNACCEPTED",
        });
    });
    it("accepts reordered ACK fields without resubmission", async () => {
        fetchMock
            .mockResolvedValueOnce(detail())
            .mockResolvedValueOnce(reply('\t {\n "msg": "",\r\n "code": 0 } \r\n'))
            .mockResolvedValueOnce(detail({ state: false }));
        expect(
            await coordinateNasRssPause(journal(), credentials(), input(), intent()),
        ).toMatchObject({ result: { status: "handler_ack_and_disabled_observed" } });
    });
    it.each(["pre-read", "post", "readback"])(
        "retains %s failure as a bounded result",
        async (phase) => {
            if (phase !== "pre-read") fetchMock.mockResolvedValueOnce(detail());
            if (phase === "readback") fetchMock.mockResolvedValueOnce(reply('{"code":0,"msg":""}'));
            fetchMock.mockRejectedValueOnce(new Error("SYNTHETIC_PRIVATE_REMOTE_ERROR"));
            const result = await coordinateNasRssPause(journal(), credentials(), input(), intent());
            expect(result).toMatchObject({
                result:
                    phase === "pre-read"
                        ? { status: "not_attempted", code: "PRE_READ_FAILED" }
                        : {
                              status: "uncertain",
                              phase,
                              code: phase === "post" ? "POST_EXCEPTION" : "READBACK_FAILED",
                          },
            });
            expect(fetchMock).toHaveBeenCalledTimes(
                phase === "pre-read" ? 1 : phase === "post" ? 2 : 3,
            );
            expect(JSON.stringify(result)).not.toContain("SYNTHETIC_PRIVATE");
        },
    );
    it("does not send again after an uncertain journal completion", async () => {
        happy();
        const j = journal();
        j.complete.mockResolvedValue(false);
        expect(await coordinateNasRssPause(j, credentials(), input(), intent())).toEqual({
            status: "storage_uncertain",
            phase: "completion",
        });
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });
    it("copies credentials before awaiting claim", async () => {
        const c = credentials();
        const j = journal();
        happy();
        j.claim.mockImplementation(async () => {
            c.origin = "https://evil.example.test";
            c.sessionCookie = "changed";
            return { kind: "claimed", claimToken: "00000000-0000-4000-8000-000000000031" };
        });
        await coordinateNasRssPause(j, c, input(), intent());
        expect(
            fetchMock.mock.calls.every(
                ([url, init]) =>
                    url === `${origin}/do` &&
                    (init!.headers as Record<string, string>).Cookie ===
                        credentials().sessionCookie,
            ),
        ).toBe(true);
    });
    it("rechecks the origin allowlist immediately before the write", async () => {
        fetchMock.mockImplementationOnce(async () => {
            vi.stubEnv("RSS_NAS_ALLOWED_ORIGINS", "");
            return detail();
        });
        expect(
            await coordinateNasRssPause(journal(), credentials(), input(), intent()),
        ).toMatchObject({ result: { status: "uncertain", phase: "post", code: "POST_EXCEPTION" } });
        expect(fetchMock).toHaveBeenCalledOnce();
    });
});

describe("bounded transport failures", () => {
    it.each([201, 204, 301, 302, 401, 403, 429, 500])(
        "does not treat HTTP %i as a detail",
        async (status) => {
            fetchMock.mockResolvedValueOnce(reply(status === 204 ? null : "PRIVATE", status));
            await expect(readNasRssPauseRequest(credentials(), 42)).rejects.toThrow(
                /^NAS单任务详情不可确认$/,
            );
            expect(fetchMock).toHaveBeenCalledOnce();
        },
    );
    it.each(["changed-url", "redirected"])(
        "rejects %s without forwarding credentials",
        async (kind) => {
            const response = new Response(JSON.stringify({ code: 0, detail: rawTask() }));
            Object.defineProperty(response, "url", {
                value: kind === "changed-url" ? "https://evil.example.test" : `${origin}/do`,
            });
            if (kind === "redirected")
                Object.defineProperty(response, "redirected", { value: true });
            fetchMock.mockResolvedValueOnce(response);
            await expect(readNasRssPauseRequest(credentials(), 42)).rejects.toThrow();
            expect(fetchMock).toHaveBeenCalledOnce();
        },
    );
    it.each(["262145", "Infinity", "-1", "invalid"])(
        "rejects invalid response length %s",
        async (length) => {
            const response = detail();
            response.headers.set("content-length", length);
            const cancel = vi.spyOn(response.body!, "cancel");
            fetchMock.mockResolvedValueOnce(response);
            await expect(readNasRssPauseRequest(credentials(), 42)).rejects.toThrow();
            expect(cancel).toHaveBeenCalled();
        },
    );
    it("caps streamed bytes even without a content-length", async () => {
        fetchMock.mockResolvedValueOnce(reply("x".repeat(262145)));
        await expect(readNasRssPauseRequest(credentials(), 42)).rejects.toThrow();
    });
    it("uses a smaller limit for the mutation ACK", async () => {
        fetchMock.mockResolvedValueOnce(detail()).mockResolvedValueOnce(reply(" ".repeat(4097)));
        expect(
            await coordinateNasRssPause(journal(), credentials(), input(), intent()),
        ).toMatchObject({ result: { status: "uncertain", phase: "post", code: "POST_EXCEPTION" } });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    it.each([new Uint8Array([0xff]), "<html>Login</html>", "", "null"])(
        "rejects malformed UTF8/JSON without exposing content",
        async (body) => {
            fetchMock.mockResolvedValueOnce(reply(body));
            await expect(readNasRssPauseRequest(credentials(), 42)).rejects.toThrow(
                /^NAS单任务详情不可确认$/,
            );
        },
    );
    it("attaches a fixed deadline and does not retry a timeout", async () => {
        const abortSpy = vi.spyOn(AbortSignal, "timeout");
        fetchMock.mockRejectedValueOnce(new DOMException("synthetic timeout", "TimeoutError"));
        await expect(readNasRssPauseRequest(credentials(), 42)).rejects.toThrow();
        expect(abortSpy).toHaveBeenCalledWith(10_000);
        expect(fetchMock).toHaveBeenCalledOnce();
        abortSpy.mockRestore();
    });
});
