import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseNasRssListing } from "../services/rss-nas.js";
import {
    pauseNasRssTask,
    type NasRssPauseIntent,
    type NasRssPauseIo,
} from "../services/rss-nas-pause.js";

const rawTask = (over: Record<string, unknown> = {}) => ({
    id: 42,
    name: "SYNTHETIC_PRIVATE_TASK",
    address: ["https://rss.example.test/feed?token=SYNTHETIC_PRIVATE_FEED"],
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
    data: { tasks, parsers: [{ id: 7, name: "SYNTHETIC_PARSER" }] },
});
const request = (over: Record<string, unknown> = {}) => ({
    taskId: 42,
    expectedTask: parseNasRssListing(listing([rawTask(over)])).tasks[0],
});
const intent = (): NasRssPauseIntent => ({
    allowPauseForThisCall: true,
    acceptGlobalSchedulerRebuild: true,
});
const makeIo = () => ({
    list: vi
        .fn<() => Promise<unknown>>()
        .mockResolvedValueOnce(listing())
        .mockResolvedValueOnce(listing([rawTask({ state: false })])),
    postJson: vi.fn<NasRssPauseIo["postJson"]>().mockResolvedValue({ code: 0, msg: "" }),
});
const noPost = (io: ReturnType<typeof makeIo>, lists = 0) => {
    expect(io.postJson).not.toHaveBeenCalled();
    expect(io.list).toHaveBeenCalledTimes(lists);
};
const fetchMock = vi.fn(() => {
    throw new Error("SYNTHETIC_NO_REAL_FETCH");
});

beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
});

describe("call-local intent and fixed numeric identity", () => {
    it("defaults to no I/O without inspecting the request or I/O capabilities", async () => {
        const trap = vi.fn(() => {
            throw new Error("SYNTHETIC_MUST_NOT_INSPECT");
        });
        const poisoned = new Proxy({}, { get: trap });
        expect(await pauseNasRssTask(poisoned as NasRssPauseIo, poisoned)).toEqual({
            status: "not_attempted",
            code: "PAUSE_NOT_OPTED_IN",
        });
        expect(trap).not.toHaveBeenCalled();
    });
    it.each([false, undefined, null, 0, 1, "true", {}, []].map((value) => [value]))(
        "requires strict true pause intent: %j",
        async (allowPauseForThisCall) => {
            const io = makeIo();
            expect(
                await pauseNasRssTask(io, request(), {
                    ...intent(),
                    allowPauseForThisCall,
                } as NasRssPauseIntent),
            ).toEqual({ status: "not_attempted", code: "PAUSE_NOT_OPTED_IN" });
            noPost(io);
        },
    );
    it.each([false, undefined, null, 0, 1, "true", {}, []].map((value) => [value]))(
        "requires separate strict true scheduler acceptance: %j",
        async (acceptGlobalSchedulerRebuild) => {
            const io = makeIo();
            expect(
                await pauseNasRssTask(io, request(), {
                    ...intent(),
                    acceptGlobalSchedulerRebuild,
                } as NasRssPauseIntent),
            ).toEqual({ status: "not_attempted", code: "SCHEDULER_REBUILD_NOT_ACCEPTED" });
            noPost(io);
        },
    );
    it.each(
        [
            0,
            -0,
            -1,
            1.5,
            2_147_483_648,
            NaN,
            Infinity,
            -Infinity,
            "42",
            true,
            false,
            null,
            undefined,
            [],
            [42],
            {},
        ].map((value) => [value]),
    )("never serializes an unsafe ID: %j", async (taskId) => {
        const io = makeIo();
        expect(await pauseNasRssTask(io, { ...request(), taskId }, intent())).toEqual({
            status: "not_attempted",
            code: "INVALID_INPUT",
        });
        noPost(io);
    });
    it.each([1, 2_147_483_647])("encodes the legal boundary ID %s exactly", async (id) => {
        const io = makeIo();
        io.list
            .mockReset()
            .mockResolvedValueOnce(listing([rawTask({ id })]))
            .mockResolvedValueOnce(listing([rawTask({ id, state: false })]));
        const expectedTask = request({ id }).expectedTask;
        expect(await pauseNasRssTask(io, { taskId: id, expectedTask }, intent())).toEqual({
            status: "handler_ack_and_disabled_observed",
        });
        expect(io.postJson).toHaveBeenCalledExactlyOnceWith(
            "/do",
            JSON.stringify({ cmd: "check_userrss_task", data: { ids: [id], flag: "disable" } }),
        );
    });
    it.each([
        null,
        undefined,
        {},
        { taskId: 42 },
        { ...request(), taskId: 43 },
        { ...request(), ids: [42] },
        { ...request(), flag: "enable" },
        { ...request(), cmd: "delete_userrss_task" },
    ])("rejects invalid or extensible request shapes: %j", async (value) => {
        const io = makeIo();
        expect(await pauseNasRssTask(io, value, intent())).toEqual({
            status: "not_attempted",
            code: "INVALID_INPUT",
        });
        noPost(io);
    });
    it.each([
        ["id", 0],
        ["name", null],
        ["addresses", []],
        ["addresses", ["a", "b"]],
        ["parsers", []],
        ["parsers", [7, 8]],
        ["parsers", [0]],
        ["interval", 0],
        ["uses", "R"],
        ["enabled", null],
        ["include", null],
        ["exclude", null],
        ["filterMode", "unknown"],
        ["filterGroupId", null],
        ["downloadSettingId", 0],
        ["savePath", null],
        ["proxy", "false"],
        ["configurationVerified", false],
        ["extra", true],
    ])("rejects an unsupported expected snapshot field %s", async (field, value) => {
        const io = makeIo();
        const input = request();
        expect(
            await pauseNasRssTask(
                io,
                {
                    ...input,
                    expectedTask: { ...input.expectedTask, [field as string]: value },
                },
                intent(),
            ),
        ).toEqual({ status: "not_attempted", code: "INVALID_INPUT" });
        noPost(io);
    });
    it("fails closed when an injected capability is missing", async () => {
        const io = { list: vi.fn() };
        expect(await pauseNasRssTask(io as unknown as NasRssPauseIo, request(), intent())).toEqual({
            status: "not_attempted",
            code: "INVALID_INPUT",
        });
        expect(io.list).not.toHaveBeenCalled();
    });
});

const drift = [
    ["name", "CHANGED"],
    ["address", ["https://changed.example.test/feed"]],
    ["parser", [8]],
    ["interval", 31],
    ["uses", "R"],
    ["state", false],
    ["include", "CHANGED_INCLUDE"],
    ["exclude", "CHANGED_EXCLUDE"],
    ["filter", 4],
    ["download_setting", 5],
    ["save_path", "/CHANGED"],
    ["proxy", true],
] as const;

describe("strict pre-read projection and disabled branch ordering", () => {
    it("accepts the existing false-success listing only through its controlled parser", async () => {
        const io = makeIo();
        expect(await pauseNasRssTask(io, request(), intent())).toEqual({
            status: "handler_ack_and_disabled_observed",
        });
        expect(io.list).toHaveBeenCalledTimes(2);
        expect(io.postJson).toHaveBeenCalledTimes(1);
        const [path, wire] = io.postJson.mock.calls[0];
        expect(path).toBe("/do");
        expect(wire).toBe('{"cmd":"check_userrss_task","data":{"ids":[42],"flag":"disable"}}');
        expect(JSON.parse(wire)).toEqual({
            cmd: "check_userrss_task",
            data: { ids: [42], flag: "disable" },
        });
        expect(wire).not.toContain("SYNTHETIC_PRIVATE");
    });
    it.each(drift)("does not write after modeled field %s drifts", async (field, value) => {
        const io = makeIo();
        io.list.mockReset().mockResolvedValue(listing([rawTask({ [field]: value })]));
        const result = await pauseNasRssTask(io, request(), intent());
        expect(result.status).toBe("not_attempted");
        expect(result).toHaveProperty(
            "code",
            field === "uses" ? "TARGET_UNSUPPORTED" : "SNAPSHOT_MISMATCH",
        );
        noPost(io, 1);
    });
    it.each([
        { address: ["a", "b"], parser: [7, 8] },
        { state: null },
        { filter: "unrecognized" },
        { proxy: "unknown" },
        { interval: 86401 },
        { include: undefined },
        { download_setting: undefined },
    ])("does not control an incomplete or unsupported current task: %j", async (over) => {
        const io = makeIo();
        io.list.mockReset().mockResolvedValue(listing([rawTask(over)]));
        expect(await pauseNasRssTask(io, request(), intent())).toEqual({
            status: "not_attempted",
            code: "TARGET_UNSUPPORTED",
        });
        noPost(io, 1);
    });
    it.each([[], [rawTask(), rawTask()], [rawTask({ id: 43 })]].map((tasks) => [tasks]))(
        "requires exactly one occurrence of the target ID",
        async (tasks) => {
            const io = makeIo();
            io.list.mockReset().mockResolvedValue(listing(tasks));
            expect(await pauseNasRssTask(io, request(), intent())).toEqual({
                status: "not_attempted",
                code: "TARGET_NOT_UNIQUE",
            });
            noPost(io, 1);
        },
    );
    it.each([
        null,
        {},
        { code: "0", data: { tasks: [], parsers: [] } },
        { code: 1, data: { tasks: [], parsers: [] } },
        { code: 0, data: { tasks: null, parsers: [] } },
        listing([rawTask({ id: 0 })]),
        listing([rawTask({ parser: [7, 8] })]),
    ])("does not mistake a failed list for an empty one: %j", async (body) => {
        const io = makeIo();
        io.list.mockReset().mockResolvedValue(body);
        expect(await pauseNasRssTask(io, request(), intent())).toEqual({
            status: "not_attempted",
            code: "PRE_READ_FAILED",
        });
        noPost(io, 1);
    });
    it("does not include unrelated task IDs in the encoded command", async () => {
        const io = makeIo();
        const other = rawTask({ id: 99, name: "OTHER" });
        io.list
            .mockReset()
            .mockResolvedValueOnce(listing([other, rawTask()]))
            .mockResolvedValueOnce(listing([other, rawTask({ state: false })]));
        expect(await pauseNasRssTask(io, request(), intent())).toHaveProperty(
            "status",
            "handler_ack_and_disabled_observed",
        );
        expect(JSON.parse(io.postJson.mock.calls[0][1]).data.ids).toEqual([42]);
    });
    it.each(["", -1, 2])(
        "retains modeled default/none/group filter semantics: %j",
        async (filter) => {
            const over = { filter, include: "", exclude: "", save_path: "", download_setting: "" };
            const io = makeIo();
            io.list
                .mockReset()
                .mockResolvedValueOnce(listing([rawTask(over)]))
                .mockResolvedValueOnce(listing([rawTask({ ...over, state: false })]));
            expect(await pauseNasRssTask(io, request(over), intent())).toEqual({
                status: "handler_ack_and_disabled_observed",
            });
        },
    );
    it("observes an exactly matching disabled task without sending POST", async () => {
        const io = makeIo();
        io.list.mockReset().mockResolvedValue(listing([rawTask({ state: false })]));
        expect(await pauseNasRssTask(io, request({ state: false }), intent())).toEqual({
            status: "disabled_observed_without_post",
        });
        noPost(io, 1);
    });
    it.each([
        [true, false, {}],
        [false, true, {}],
        [false, false, { name: "CHANGED" }],
    ])(
        "does not hide state/configuration drift behind an already-disabled branch",
        async (expected, actual, over) => {
            const io = makeIo();
            io.list.mockReset().mockResolvedValue(listing([rawTask({ ...over, state: actual })]));
            expect(await pauseNasRssTask(io, request({ state: expected }), intent())).toEqual({
                status: "not_attempted",
                code: "SNAPSHOT_MISMATCH",
            });
            noPost(io, 1);
        },
    );
    it("fixes the ID, deep snapshot, intent and bound methods before the first await", async () => {
        const io = makeIo();
        let release!: (body: unknown) => void;
        io.list
            .mockReset()
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        release = resolve;
                    }),
            )
            .mockResolvedValueOnce(listing([rawTask({ state: false })]));
        const originalPost = io.postJson;
        const input = request();
        const permission = intent();
        const pending = pauseNasRssTask(io, input, permission);
        input.taskId = 0;
        input.expectedTask.id = 0;
        input.expectedTask.addresses[0] = "CHANGED";
        input.expectedTask.parsers[0] = 0;
        input.expectedTask.name = "CHANGED";
        permission.allowPauseForThisCall = false;
        io.postJson = vi.fn().mockRejectedValue(new Error("SYNTHETIC_CHANGED_METHOD"));
        release(listing());
        expect(await pending).toEqual({ status: "handler_ack_and_disabled_observed" });
        expect(originalPost).toHaveBeenCalledExactlyOnceWith(
            "/do",
            '{"cmd":"check_userrss_task","data":{"ids":[42],"flag":"disable"}}',
        );
        expect(io.postJson).not.toHaveBeenCalled();
    });
});

const badAcks: Array<[string, unknown]> = [
    ["null", null],
    ["undefined", undefined],
    ["boolean", false],
    ["number", 0],
    ["string", "0"],
    ["array", []],
    ["empty", {}],
    ["missing message", { code: 0 }],
    ["string code", { code: "0", msg: "" }],
    ["false code", { code: false, msg: "" }],
    ["handler failure", { code: 1, msg: "SYNTHETIC_PRIVATE_FAILURE" }],
    ["nonempty message", { code: 0, msg: "SYNTHETIC_PRIVATE_MESSAGE" }],
    ["null message", { code: 0, msg: null }],
    ["object message", { code: 0, msg: {} }],
    ["list-shaped", { code: 0, success: false, data: {} }],
    ["nested handler", { data: { code: 0, msg: "" } }],
    ["extra data", { code: 0, msg: "", data: {} }],
    ["extra success", { code: 0, msg: "", success: true }],
    ["symbol key", { code: 0, msg: "", [Symbol("extra")]: true }],
    ["inherited fields", Object.create({ code: 0, msg: "" })],
];

describe("handler-shaped ACK and uncertain writes", () => {
    it.each(badAcks)("rejects %s without readback or another write", async (_name, reply) => {
        const io = makeIo();
        io.postJson.mockResolvedValue(reply);
        expect(await pauseNasRssTask(io, request(), intent())).toEqual({
            status: "uncertain",
            phase: "post",
            code: "ACK_UNACCEPTED",
        });
        expect(io.postJson).toHaveBeenCalledTimes(1);
        expect(io.list).toHaveBeenCalledTimes(1);
    });
    it.each(["code", "msg"])("does not execute an ACK %s accessor", async (key) => {
        const io = makeIo();
        const touched = vi.fn(() => {
            throw new Error("SYNTHETIC_PRIVATE_GETTER");
        });
        const reply = { code: 0, msg: "" };
        Object.defineProperty(reply, key, { get: touched });
        io.postJson.mockResolvedValue(reply);
        expect(await pauseNasRssTask(io, request(), intent())).toEqual({
            status: "uncertain",
            phase: "post",
            code: "ACK_UNACCEPTED",
        });
        expect(touched).not.toHaveBeenCalled();
        expect(io.list).toHaveBeenCalledTimes(1);
    });
    it("treats ACK reflection failure as uncertain and does not inspect its exception", async () => {
        const io = makeIo();
        const reply = new Proxy(
            {},
            {
                ownKeys() {
                    throw new Error("SYNTHETIC_PRIVATE_ACK");
                },
            },
        );
        io.postJson.mockResolvedValue(reply);
        expect(await pauseNasRssTask(io, request(), intent())).toEqual({
            status: "uncertain",
            phase: "post",
            code: "ACK_UNACCEPTED",
        });
        expect(io.list).toHaveBeenCalledTimes(1);
    });
    it.each([
        ["Error", (): unknown => new Error("SYNTHETIC_PRIVATE_EXCEPTION")],
        ["string", (): unknown => "SYNTHETIC_PRIVATE_EXCEPTION"],
        ["null", (): unknown => null],
        ["undefined", (): unknown => undefined],
    ] as const)("does not retry a POST rejected with %s", async (_name, error) => {
        const io = makeIo();
        io.postJson.mockRejectedValue(error());
        expect(await pauseNasRssTask(io, request(), intent())).toEqual({
            status: "uncertain",
            phase: "post",
            code: "POST_EXCEPTION",
        });
        expect(io.postJson).toHaveBeenCalledTimes(1);
        expect(io.list).toHaveBeenCalledTimes(1);
    });
    it("does not infer no side effect from a write that changed state and then threw", async () => {
        let enabled = true;
        let posts = 0;
        let reads = 0;
        const touched = vi.fn(() => {
            throw new Error("SYNTHETIC_PRIVATE_EXCEPTION_ACCESS");
        });
        const secret = new Proxy(Object.create(null) as object, {
            get: touched,
            getPrototypeOf: touched,
            ownKeys: touched,
        });
        const io: NasRssPauseIo = {
            async list() {
                reads++;
                return listing([rawTask({ state: enabled })]);
            },
            postJson() {
                posts++;
                enabled = false;
                throw secret;
            },
        };
        expect(await pauseNasRssTask(io, request(), intent())).toEqual({
            status: "uncertain",
            phase: "post",
            code: "POST_EXCEPTION",
        });
        expect(enabled).toBe(false);
        expect([reads, posts]).toEqual([1, 1]);
        expect(touched).not.toHaveBeenCalled();
    });
});

describe("readback, manual changes and evidence limits", () => {
    it.each(drift)("does not override a readback %s change", async (field, value) => {
        const io = makeIo();
        const over = field === "state" ? { state: true } : { state: false, [field]: value };
        io.list
            .mockReset()
            .mockResolvedValueOnce(listing())
            .mockResolvedValueOnce(listing([rawTask(over)]));
        expect(await pauseNasRssTask(io, request(), intent())).toEqual({
            status: "uncertain",
            phase: "readback",
            code: "READBACK_MISMATCH",
        });
        expect(io.list).toHaveBeenCalledTimes(2);
        expect(io.postJson).toHaveBeenCalledTimes(1);
    });
    it.each(
        [
            [],
            [rawTask({ state: false }), rawTask({ state: false })],
            [rawTask({ id: 99, state: false })],
            [rawTask({ state: null })],
            [rawTask({ state: false, filter: "unknown" })],
            [rawTask({ state: false, proxy: "unknown" })],
        ].map((tasks) => [tasks]),
    )("does not claim success from missing, duplicate or unsupported readback", async (tasks) => {
        const io = makeIo();
        io.list.mockReset().mockResolvedValueOnce(listing()).mockResolvedValueOnce(listing(tasks));
        expect(await pauseNasRssTask(io, request(), intent())).toEqual({
            status: "uncertain",
            phase: "readback",
            code: "READBACK_MISMATCH",
        });
        expect(io.postJson).toHaveBeenCalledTimes(1);
    });
    it.each([null, {}, { code: 1 }, listing([rawTask({ id: 0 })])])(
        "does not treat a failed readback as an unchanged task: %j",
        async (body) => {
            const io = makeIo();
            io.list.mockReset().mockResolvedValueOnce(listing()).mockResolvedValueOnce(body);
            expect(await pauseNasRssTask(io, request(), intent())).toEqual({
                status: "uncertain",
                phase: "readback",
                code: "READBACK_FAILED",
            });
            expect(io.list).toHaveBeenCalledTimes(2);
            expect(io.postJson).toHaveBeenCalledTimes(1);
        },
    );
    it.each(["pre-read", "readback"])(
        "redacts %s exceptions without inspecting them",
        async (phase) => {
            const io = makeIo();
            const touched = vi.fn(() => {
                throw new Error("SYNTHETIC_PRIVATE_ACCESS");
            });
            const error = new Proxy(Object.create(null) as object, {
                get: touched,
                getPrototypeOf: touched,
                ownKeys: touched,
            });
            io.list.mockReset();
            if (phase === "readback") io.list.mockResolvedValueOnce(listing());
            io.list.mockRejectedValueOnce(error);
            const result = await pauseNasRssTask(io, request(), intent());
            expect(result).toEqual(
                phase === "pre-read"
                    ? { status: "not_attempted", code: "PRE_READ_FAILED" }
                    : { status: "uncertain", phase: "readback", code: "READBACK_FAILED" },
            );
            expect(touched).not.toHaveBeenCalled();
            expect(JSON.stringify(result)).not.toContain("SYNTHETIC_PRIVATE");
            expect(io.postJson).toHaveBeenCalledTimes(phase === "pre-read" ? 0 : 1);
        },
    );
    it("returns only observations, with no configuration, task ID or lifecycle authority fields", async () => {
        const io = makeIo();
        const result = await pauseNasRssTask(io, request(), intent());
        expect(result).toEqual({ status: "handler_ack_and_disabled_observed" });
        for (const key of [
            "success",
            "paused",
            "authorized",
            "remoteVerified",
            "freshness",
            "executionAllowed",
            "taskId",
            "expectedTask",
            "cause",
            "response",
        ]) {
            expect(result).not.toHaveProperty(key);
        }
        expect(JSON.stringify(result)).not.toContain("SYNTHETIC_PRIVATE");
    });
    it("does not claim cross-call deduplication or serialize two explicit invocations", async () => {
        const io = makeIo();
        let reads = 0;
        io.list
            .mockReset()
            .mockImplementation(async () => listing([rawTask({ state: ++reads <= 2 })]));
        expect(
            await Promise.all([
                pauseNasRssTask(io, request(), intent()),
                pauseNasRssTask(io, request(), intent()),
            ]),
        ).toEqual([
            { status: "handler_ack_and_disabled_observed" },
            { status: "handler_ack_and_disabled_observed" },
        ]);
        expect(io.postJson).toHaveBeenCalledTimes(2);
        expect(io.list).toHaveBeenCalledTimes(4);
    });
});
