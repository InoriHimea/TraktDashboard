import { Buffer } from "node:buffer";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readRssMappingAuditInput } from "../../../scripts/audit-rss-mapping.js";
import {
    MAX_RSS_MAPPING_AUDIT_BYTES,
    runRssLifecycleMappingAudit,
} from "../src/services/rss-lifecycle-mapping-audit.js";
import { evaluateRssLifecycleMapping } from "../src/services/rss-lifecycle-mapping.js";

// 模块 mock 仅属于本测试文件；不替换真实 fs/process 对象上的方法。
const fsMock = vi.hoisted(() => ({
    constants: {
        O_RDONLY: 0 as number | undefined,
        O_NOFOLLOW: 0x20000 as number | undefined,
        O_NONBLOCK: 0x800 as number | undefined,
    },
    openSync: vi.fn<(path: string, flags: number) => number>(),
    fstatSync: vi.fn<
        (
            fd: number,
            options: { bigint: true },
        ) => {
            size: bigint;
            mtimeNs: bigint;
            ctimeNs: bigint;
            isFile: () => boolean;
        }
    >(),
    readSync:
        vi.fn<
            (
                fd: number,
                buffer: Uint8Array,
                offset: number,
                length: number,
                position: null,
            ) => number
        >(),
    closeSync: vi.fn<(fd: number) => void>(),
}));

const processMock = vi.hoisted(() => ({
    argv: ["bun", "audit-rss-mapping.ts", "--input", "/synthetic/import-sentinel.json"],
    stdout: { write: vi.fn<(text: string) => boolean>() },
    stderr: { write: vi.fn<(text: string) => boolean>() },
    exitCode: undefined as number | undefined,
}));

vi.mock("node:fs", () => fsMock);
vi.mock("node:process", () => ({ default: processMock }));

// 在任何 hook 重置 mock 前记录静态导入行为；argv 故意包含可用的 --input。
const importEffects = {
    open: fsMock.openSync.mock.calls.length,
    stat: fsMock.fstatSync.mock.calls.length,
    read: fsMock.readSync.mock.calls.length,
    close: fsMock.closeSync.mock.calls.length,
    stdout: processMock.stdout.write.mock.calls.length,
    stderr: processMock.stderr.write.mock.calls.length,
    exitCode: processMock.exitCode,
};

const inputPath = "/synthetic/private-path-sentinel.json";
const fd = 73;
const mtimeNs = 9_007_199_254_740_992n;
const ctimeNs = 18_014_398_509_481_984n;
const argumentError = "参数错误（invalid-cli-arguments）。使用 --help 查看用法；未读取输入。\n";
const readError =
    "读取失败（input-read-or-decode-failed）。输入须为稳定的普通 .json 文件、" +
    "严格 UTF-8，且不超过 65536 字节；未执行变更。\n";
const expectedUsage = [
    "用法：",
    "  bun --no-env-file --no-install scripts/audit-rss-mapping.ts --input <材料.json>",
    "  bun --no-env-file --no-install scripts/audit-rss-mapping.ts --help",
    "仅接受显式本地普通 .json 文件；最多 65536 字节，严格 UTF-8。",
    "输入须为 TD-023 原始紧凑 wire；不去 BOM、空白或尾换行，不修复或重建材料。",
    "仅离线只读诊断，不采集环境、不连接远端、不提供执行能力。",
    "退出码：0=本地材料一致，不证明真实、新鲜、完整或获准执行；2=材料缺口；",
    "1=参数、读取/解码或 invalid-input。--help 退出 0，仅显示帮助，不作材料诊断。",
    "",
].join("\n");

type FakeStat = ReturnType<typeof fsMock.fstatSync>;

function resetMockState(): void {
    fsMock.constants.O_RDONLY = 0;
    fsMock.constants.O_NOFOLLOW = 0x20000;
    fsMock.constants.O_NONBLOCK = 0x800;
    fsMock.openSync.mockReset();
    fsMock.fstatSync.mockReset();
    fsMock.readSync.mockReset();
    fsMock.closeSync.mockReset();
    processMock.stdout.write.mockReset();
    processMock.stderr.write.mockReset();
    processMock.exitCode = undefined;
}

beforeEach(() => {
    resetMockState();
    fsMock.openSync.mockReturnValue(fd);
});

afterEach(resetMockState);

afterAll(() => {
    resetMockState();
    vi.doUnmock("node:fs");
    vi.doUnmock("node:process");
});

function syntheticMaterial() {
    const context = {
        userNamespace: "a".repeat(64),
        connectionIdentity: "b".repeat(64),
        connectionGeneration: 914_573,
    };
    const feedIdentity = {
        domain: "c".repeat(64),
        method: "sha256-exact-feed-utf8-v1",
    };
    const source = { composition: "single-list", batchTag: "d".repeat(64) };
    const task = {
        remoteTaskId: 731_927,
        context,
        source,
        feedIdentity,
        feedCoverage: "caller-declared-complete",
        feedFingerprints: ["e".repeat(64)],
        targetBasis: "caller-declared-task-scope",
        targetCoverage: "caller-declared-complete",
        targets: [{ tmdbId: 624_781, season: 1 }],
    };
    const draft = {
        draftId: 843_269,
        remoteTaskId: task.remoteTaskId,
        context,
        feedIdentity,
        feedFingerprint: task.feedFingerprints[0],
        binding: {
            tmdbId: 624_781,
            season: 1,
            confirmSingleSeasonFeed: true,
            episodeRange: null,
        },
    };
    return {
        schemaVersion: 1,
        subject: { draftId: draft.draftId, remoteTaskId: task.remoteTaskId, context },
        feedIdentity,
        taskSource: source,
        callerClaims: {
            allTaskOccurrencesForSubject: "caller-declared-complete",
            allDraftLinksForSubject: "caller-declared-complete",
        },
        taskRows: [task] as const,
        draftRows: [draft] as const,
    };
}

function expectRunnerMatchesEvaluator(text: string, exitCode: 0 | 1 | 2) {
    const readInput = vi.fn<(path: string) => string>(() => text);
    const report = evaluateRssLifecycleMapping(text);
    const actual = runRssLifecycleMappingAudit(["--input", inputPath], readInput);
    expect(actual).toEqual({
        exitCode,
        stdout: JSON.stringify(report, null, 2) + "\n",
        stderr: "",
    });
    expect(JSON.parse(actual.stdout)).toEqual(report);
    expect(report).toMatchObject({
        readOnly: true,
        executionAllowed: false,
        remoteVerified: false,
        freshness: "unverified",
    });
    expect(readInput).toHaveBeenCalledTimes(1);
    expect(readInput).toHaveBeenCalledWith(inputPath);
    return { actual, report };
}

function makeStat(size: bigint, overrides: Partial<FakeStat> = {}): FakeStat {
    return { size, mtimeNs, ctimeNs, isFile: () => true, ...overrides };
}

function installFile(
    bytes: Uint8Array,
    options: {
        chunks?: readonly number[];
        before?: Partial<FakeStat>;
        after?: Partial<FakeStat>;
    } = {},
) {
    const before = makeStat(BigInt(bytes.byteLength), options.before);
    const after = makeStat(BigInt(bytes.byteLength), options.after);
    fsMock.fstatSync.mockReset().mockReturnValueOnce(before).mockReturnValue(after);
    let cursor = 0;
    let step = 0;
    fsMock.readSync.mockReset().mockImplementation((_, buffer, offset, length) => {
        const requestedChunk = options.chunks?.[step++] ?? length;
        const count = Math.min(length, requestedChunk, bytes.byteLength - cursor);
        buffer.set(bytes.subarray(cursor, cursor + count), offset);
        cursor += count;
        return count;
    });
    return { before, after };
}

function expectFixedReadError(): void {
    const actual = runRssLifecycleMappingAudit(["--input", inputPath], readRssMappingAuditInput);
    expect(actual).toEqual({ exitCode: 1, stdout: "", stderr: readError });
    expect(actual.stderr).not.toContain(inputPath);
}

function expectFileMatchesEvaluator(text: string, exitCode: 0 | 1 | 2): void {
    const report = evaluateRssLifecycleMapping(text);
    expect(runRssLifecycleMappingAudit(["--input", inputPath], readRssMappingAuditInput)).toEqual({
        exitCode,
        stdout: JSON.stringify(report, null, 2) + "\n",
        stderr: "",
    });
}

function dangerousException(throughSpy = false) {
    const touched = vi.fn();
    if (throughSpy) {
        // vi.fn 自身会对抛出值做 instanceof；spy 内用带毒 Error 保留属性访问检测。
        // 普通 reader/isFile 路径仍直接抛 Proxy，独立检测产品是否访问异常原型。
        const value = new Error("synthetic-exception");
        void value.stack;
        const fail = () => {
            touched();
            throw new Error("synthetic-exception-access-must-not-happen");
        };
        Object.defineProperties(value, {
            message: { get: fail },
            stack: { get: fail },
            code: { get: fail },
            toString: { get: fail },
            [Symbol.toPrimitive]: { get: fail },
        });
        return { value, touched };
    }
    const value = new Proxy(Object.create(null) as object, {
        get() {
            touched();
            throw new Error("synthetic-exception-access-must-not-happen");
        },
        getPrototypeOf() {
            touched();
            throw new Error("synthetic-prototype-access-must-not-happen");
        },
        ownKeys() {
            touched();
            throw new Error("synthetic-key-access-must-not-happen");
        },
    });
    return { value, touched };
}

describe("runRssLifecycleMappingAudit", () => {
    it("导入脚本不执行入口、不读取输入、不输出或设置退出码", () => {
        expect(importEffects).toEqual({
            open: 0,
            stat: 0,
            read: 0,
            close: 0,
            stdout: 0,
            stderr: 0,
            exitCode: undefined,
        });
    });

    it("固定帮助不诊断也不调用 reader", () => {
        const readInput = vi.fn<(path: string) => string>();
        expect(runRssLifecycleMappingAudit(Object.freeze(["--help"]), readInput)).toEqual({
            exitCode: 0,
            stdout: expectedUsage,
            stderr: "",
        });
        expect(readInput).not.toHaveBeenCalled();
        expect(MAX_RSS_MAPPING_AUDIT_BYTES).toBe(65_536);
    });

    const invalidArguments: [string, readonly string[]][] = [
        ["无参数", []],
        ["缺少路径", ["--input"]],
        ["空路径", ["--input", ""]],
        ["stdin", ["--input", "-"]],
        ["非 JSON", ["--input", "input.txt"]],
        ["大写后缀", ["--input", "input.JSON"]],
        ["NUL", ["--input", "private\0sentinel.json"]],
        ["file URI", ["--input", "file:/synthetic/input.json"]],
        ["http URI", ["--input", "http://synthetic.invalid/input.json"]],
        ["https URI", ["--input", "https://synthetic.invalid/input.json"]],
        ["自定义 URI", ["--input", "X+v1.-:input.json"]],
        ["盘符也符合 URI 前缀", ["--input", "C:input.json"]],
        ["等号选项", ["--input=input.json"]],
        ["重复 input", ["--input", "input.json", "--input", "other.json"]],
        ["多余位置参数", ["--input", "input.json", "other.json"]],
        ["help 后接参数", ["--help", "--input", "input.json"]],
        ["input 后接 help", ["--input", "input.json", "--help"]],
        ["重复 help", ["--help", "--help"]],
        ["help 作为路径", ["--input", "--help"]],
        ["未知选项", ["--unknown", "input.json"]],
        ["apply", ["--apply"]],
        ["execute", ["--execute", "input.json"]],
        ["collect", ["--collect", "input.json"]],
        ["尾空白不能修复", ["--input", "input.json "]],
    ];

    it.each(invalidArguments)("参数拒绝：%s", (_, args) => {
        const readInput = vi.fn<(path: string) => string>();
        const actual = runRssLifecycleMappingAudit(Object.freeze([...args]), readInput);
        expect(actual).toEqual({ exitCode: 1, stdout: "", stderr: argumentError });
        expect(readInput).not.toHaveBeenCalled();
    });

    it.each([
        "/synthetic/absolute.json",
        "./synthetic/relative.json",
        "../synthetic/parent.json",
        "  ./literal leading space.json",
        "~/literal-home.json",
        "$SYNTHETIC/literal-variable.json",
    ])("路径按字面只传递一次：%s", (path) => {
        const text = JSON.stringify(syntheticMaterial());
        const readInput = vi.fn<(value: string) => string>(() => text);
        const actual = runRssLifecycleMappingAudit(Object.freeze(["--input", path]), readInput);
        expect(actual).toEqual({
            exitCode: 0,
            stdout: JSON.stringify(evaluateRssLifecycleMapping(text), null, 2) + "\n",
            stderr: "",
        });
        expect(readInput).toHaveBeenCalledTimes(1);
        expect(readInput).toHaveBeenCalledWith(path);
    });

    it("一致材料直接输出既有报告，不增添执行资格", () => {
        const { report } = expectRunnerMatchesEvaluator(JSON.stringify(syntheticMaterial()), 0);
        expect(report.outcome).toBe("offline-mapping-material-consistent-only");
    });

    const gapCases: [string, () => unknown][] = [
        ["未知集合保留 null", () => ({ ...syntheticMaterial(), taskRows: null, draftRows: null })],
        [
            "partial/unknown 覆盖",
            () => ({
                ...syntheticMaterial(),
                callerClaims: {
                    allTaskOccurrencesForSubject: "partial",
                    allDraftLinksForSubject: "unknown",
                },
            }),
        ],
        [
            "未知 feed/target/binding",
            () => {
                const input = syntheticMaterial();
                return {
                    ...input,
                    taskRows: [{ ...input.taskRows[0], feedFingerprints: null, targets: null }],
                    draftRows: [{ ...input.draftRows[0], binding: null }],
                };
            },
        ],
        [
            "重复行与出现次数",
            () => {
                const input = syntheticMaterial();
                return {
                    ...input,
                    taskRows: [input.taskRows[0], input.taskRows[0]],
                    draftRows: [input.draftRows[0], input.draftRows[0]],
                };
            },
        ],
        [
            "主体不一致",
            () => {
                const input = syntheticMaterial();
                return {
                    ...input,
                    draftRows: [{ ...input.draftRows[0], draftId: 843_270 }],
                };
            },
        ],
        [
            "目标不一致",
            () => {
                const input = syntheticMaterial();
                return {
                    ...input,
                    taskRows: [{ ...input.taskRows[0], targets: [{ tmdbId: 624_782, season: 1 }] }],
                };
            },
        ],
        [
            "上下文未知",
            () => {
                const input = syntheticMaterial();
                return {
                    ...input,
                    subject: {
                        ...input.subject,
                        context: { ...input.subject.context, connectionGeneration: null },
                    },
                };
            },
        ],
    ];

    it.each(gapCases)("缺口退出 2 且不复刻 reasons/计数规则：%s", (_, makeInput) => {
        const { report } = expectRunnerMatchesEvaluator(JSON.stringify(makeInput()), 2);
        expect(report.outcome).toBe("mapping-material-gaps");
    });

    const invalidWireCases: [string, (compact: string) => string][] = [
        ["零长度", () => ""],
        ["坏 JSON", () => "{"],
        ["尾换行", (text) => text + "\n"],
        ["前空白", (text) => " " + text],
        ["后空白", (text) => text + " "],
        ["缩进", (text) => JSON.stringify(JSON.parse(text), null, 2)],
        ["重复键", (text) => '{"schemaVersion":1,' + text.slice(1)],
        ["非无损小数", (text) => text.replace('"schemaVersion":1', '"schemaVersion":1.0')],
        ["非无损指数", (text) => text.replace('"schemaVersion":1', '"schemaVersion":1e0')],
        ["schema 外字段", (text) => '{"sentinelExtra":true,' + text.slice(1)],
        ["原型键", (text) => '{"__proto__":null,' + text.slice(1)],
        ["原型方法键", (text) => '{"constructor":null,' + text.slice(1)],
        ["BOM", (text) => String.fromCharCode(0xfeff) + text],
        ["字符串 wire 超限", () => "x".repeat(65_537)],
        ["多字节 wire 超限", () => "中".repeat(21_846)],
    ];

    it.each(invalidWireCases)("wire 原样交 evaluator：%s", (_, transform) => {
        const text = transform(JSON.stringify(syntheticMaterial()));
        const { report } = expectRunnerMatchesEvaluator(text, 1);
        expect(report.outcome).toBe("invalid-input");
    });

    it("允许 evaluator 接受的可保留键顺序，不新增排序要求", () => {
        const { schemaVersion, ...rest } = syntheticMaterial();
        const text = JSON.stringify({ ...rest, schemaVersion });
        expect(text.startsWith('{"subject":')).toBe(true);
        expectRunnerMatchesEvaluator(text, 0);
    });

    it.each([
        ["Error", (): unknown => new Error("/synthetic/private-path-sentinel.json raw-id-731927")],
        ["字符串", (): unknown => "/synthetic/private-path-sentinel.json raw-id-731927"],
        ["null", (): unknown => null],
        ["undefined", (): unknown => undefined],
    ] as const)("reader 异常只输出固定安全错误：%s", (_, makeError) => {
        const readInput = vi.fn<(path: string) => string>(() => {
            throw makeError();
        });
        expect(runRssLifecycleMappingAudit(["--input", inputPath], readInput)).toEqual({
            exitCode: 1,
            stdout: "",
            stderr: readError,
        });
        expect(readInput).toHaveBeenCalledTimes(1);
    });

    it("不访问异常的属性、原型或字符串化方法", () => {
        const unsafe = dangerousException();
        const readInput = () => {
            throw unsafe.value;
        };
        expect(runRssLifecycleMappingAudit(["--input", inputPath], readInput)).toEqual({
            exitCode: 1,
            stdout: "",
            stderr: readError,
        });
        expect(unsafe.touched).not.toHaveBeenCalled();
    });

    it.each(["consistent", "gaps", "invalid"] as const)(
        "报告及固定错误不泄漏路径、原始 ID 或指纹：%s",
        (kind) => {
            const input = syntheticMaterial();
            const text = JSON.stringify(
                kind === "gaps"
                    ? { ...input, draftRows: [input.draftRows[0], input.draftRows[0]] }
                    : kind === "invalid"
                      ? { ...input, rawSentinel: "raw-content-sentinel" }
                      : input,
            );
            const expectedExitCode = kind === "consistent" ? 0 : kind === "gaps" ? 2 : 1;
            const { actual } = expectRunnerMatchesEvaluator(text, expectedExitCode);
            for (const sentinel of [
                inputPath,
                "raw-content-sentinel",
                "731927",
                "843269",
                "624781",
                "914573",
                ...["a", "b", "c", "d", "e"].map((letter) => letter.repeat(64)),
            ]) {
                expect(actual.stdout + actual.stderr).not.toContain(sentinel);
            }
        },
    );
});

describe("readRssMappingAuditInput（隔离 fs mock）", () => {
    beforeEach(() => {
        installFile(Buffer.from("{}", "utf8"));
    });

    afterEach(() => {
        const opened = fsMock.openSync.mock.results.filter((entry) => entry.type === "return");
        expect(fsMock.openSync.mock.calls.length).toBeLessThanOrEqual(1);
        expect(fsMock.closeSync).toHaveBeenCalledTimes(opened.length);
        if (opened.length === 1) expect(fsMock.closeSync).toHaveBeenCalledWith(fd);
    });

    it("直接 open 安全标志，在同一 fd 上用 bigint stat，原样返回文本", () => {
        const text = " \n合成😀材料\n ";
        installFile(Buffer.from(text, "utf8"));
        expect(readRssMappingAuditInput(inputPath)).toBe(text);
        expect(fsMock.openSync).toHaveBeenCalledWith(inputPath, 0x20000 | 0x800);
        expect(fsMock.fstatSync.mock.calls).toEqual([
            [fd, { bigint: true }],
            [fd, { bigint: true }],
        ]);
        for (const [actualFd, buffer, offset, length, position] of fsMock.readSync.mock.calls) {
            expect(actualFd).toBe(fd);
            expect(buffer.byteLength).toBe(65_537);
            expect(length).toBe(buffer.byteLength - offset);
            expect(position).toBeNull();
        }
    });

    it.each(["O_RDONLY", "O_NOFOLLOW", "O_NONBLOCK"] as const)(
        "所需标志 %s 缺失时在 open 前失败关闭",
        (flag) => {
            fsMock.constants[flag] = undefined;
            expectFixedReadError();
            expect(fsMock.openSync).not.toHaveBeenCalled();
            expect(fsMock.fstatSync).not.toHaveBeenCalled();
            expect(fsMock.readSync).not.toHaveBeenCalled();
        },
    );

    it.each(["O_NOFOLLOW", "O_NONBLOCK"] as const)("安全标志 %s 为 0 时不降级", (flag) => {
        fsMock.constants[flag] = 0;
        expectFixedReadError();
        expect(fsMock.openSync).not.toHaveBeenCalled();
    });

    it("无效数值标志不能经位运算降级为 0", () => {
        fsMock.constants.O_NONBLOCK = Number.NaN;
        expectFixedReadError();
        expect(fsMock.openSync).not.toHaveBeenCalled();
    });

    it("拒绝非普通文件（目录、FIFO 或设备），不读取", () => {
        installFile(new Uint8Array(), { before: { isFile: () => false } });
        expectFixedReadError();
        expect(fsMock.fstatSync).toHaveBeenCalledTimes(1);
        expect(fsMock.readSync).not.toHaveBeenCalled();
    });

    it.each([-1n, 65_537n, 131_072n, 9_007_199_254_740_993n])(
        "预检 size=%s 时拒绝且不读取",
        (size) => {
            installFile(new Uint8Array(), { before: { size } });
            expectFixedReadError();
            expect(fsMock.fstatSync).toHaveBeenCalledTimes(1);
            expect(fsMock.readSync).not.toHaveBeenCalled();
        },
    );

    it("字符数虽少但 UTF-8 字节超限仍在读取前拒绝", () => {
        const text = "中".repeat(21_846);
        const bytes = Buffer.from(text, "utf8");
        expect(text.length).toBeLessThan(65_536);
        expect(bytes.byteLength).toBeGreaterThan(65_536);
        installFile(bytes);
        expectFixedReadError();
        expect(fsMock.readSync).not.toHaveBeenCalled();
    });

    it("空普通文件进入 evaluator，而不是文件层错误", () => {
        installFile(new Uint8Array());
        expectFileMatchesEvaluator("", 1);
        expect(fsMock.readSync).toHaveBeenCalledTimes(1);
        expect(fsMock.fstatSync).toHaveBeenCalledTimes(2);
    });

    it("65536 字节恰好可读，并读取一次剩余 1 字节以确认 EOF", () => {
        const text = "x".repeat(65_536);
        installFile(Buffer.from(text, "utf8"));
        expectFileMatchesEvaluator(text, 1);
        expect(fsMock.readSync).toHaveBeenCalledTimes(2);
        expect(fsMock.readSync.mock.calls[0]?.slice(2)).toEqual([0, 65_537, null]);
        expect(fsMock.readSync.mock.calls[1]?.slice(2)).toEqual([65_536, 1, null]);
        expect(fsMock.fstatSync).toHaveBeenCalledTimes(2);
    });

    it("合法短读持续读取，只有 0 才视为 EOF", () => {
        const text = "合成😀short-read-material";
        const bytes = Buffer.from(text, "utf8");
        installFile(bytes, { chunks: [1, 2, 1, 3] });
        expect(readRssMappingAuditInput(inputPath)).toBe(text);
        expect(fsMock.readSync).toHaveBeenCalledTimes(6);
        const results = fsMock.readSync.mock.results.map((entry) => entry.value);
        expect(results.slice(0, 4)).toEqual([1, 2, 1, 3]);
        expect(results.at(-1)).toBe(0);
        expect(fsMock.fstatSync).toHaveBeenCalledTimes(2);
    });

    it("读取中增长时最多读 65537 字节，触顶即拒绝，不再确认 EOF", () => {
        installFile(Buffer.alloc(65_538, 0x78), {
            before: { size: 65_536n },
            chunks: [1, 65_534, 1, 1],
        });
        expectFixedReadError();
        expect(fsMock.readSync).toHaveBeenCalledTimes(4);
        expect(fsMock.readSync.mock.calls.map((call) => call.slice(2))).toEqual([
            [0, 65_537, null],
            [1, 65_536, null],
            [65_535, 2, null],
            [65_536, 1, null],
        ]);
        const total = fsMock.readSync.mock.results.reduce(
            (sum, entry) => sum + (entry.type === "return" ? entry.value : 0),
            0,
        );
        expect(total).toBe(65_537);
        expect(fsMock.fstatSync).toHaveBeenCalledTimes(1);
    });

    it.each([-1n, 1n])("实际长度与稳定的前后 size 不同仍拒绝：差值 %s", (delta) => {
        const bytes = Buffer.from("synthetic-length", "utf8");
        const size = BigInt(bytes.byteLength) + delta;
        installFile(bytes, { before: { size }, after: { size } });
        expectFixedReadError();
        expect(fsMock.fstatSync).toHaveBeenCalledTimes(2);
    });

    it.each([
        ["size", { size: 3n }],
        ["mtimeNs", { mtimeNs: mtimeNs + 1n }],
        ["ctimeNs", { ctimeNs: ctimeNs + 1n }],
    ] satisfies [string, Partial<FakeStat>][])(
        "前后仅 %s 变化即拒绝，纳秒值不经 Number 截断",
        (_, after) => {
            installFile(Buffer.from("{}", "utf8"), { after });
            expectFixedReadError();
            expect(fsMock.fstatSync).toHaveBeenCalledTimes(2);
        },
    );

    it("UTF-8 BOM 保留为 U+FEFF，不在 reader 吞掉", () => {
        const text = String.fromCharCode(0xfeff) + JSON.stringify(syntheticMaterial());
        installFile(Buffer.from(text, "utf8"));
        const actual = readRssMappingAuditInput(inputPath);
        expect(actual.charCodeAt(0)).toBe(0xfeff);
        expect(actual).toBe(text);
        expectRunnerMatchesEvaluator(actual, 1);
    });

    it("BOM 文件经完整 reader/运行器得到既有 invalid-input 报告", () => {
        const text = String.fromCharCode(0xfeff) + JSON.stringify(syntheticMaterial());
        installFile(Buffer.from(text, "utf8"));
        expectFileMatchesEvaluator(text, 1);
    });

    it.each([
        ["非法延续字节", [0x80]],
        ["过长编码", [0xc0, 0xaf]],
        ["截断多字节字符", [0xe2, 0x82]],
        ["UTF-8 代理码位", [0xed, 0xa0, 0x80]],
        ["超出 Unicode 范围", [0xf4, 0x90, 0x80, 0x80]],
        ["UTF-16LE BOM", [0xff, 0xfe, 0x7b, 0x00]],
        ["UTF-16BE BOM", [0xfe, 0xff, 0x00, 0x7b]],
    ] satisfies [string, number[]][])("严格解码拒绝：%s", (_, bytes) => {
        installFile(Uint8Array.from(bytes));
        expectFixedReadError();
        expect(fsMock.fstatSync).toHaveBeenCalledTimes(2);
    });

    it("无 BOM 的 UTF-16 ASCII 字节若是合法 UTF-8，则交 evaluator 拒绝内容", () => {
        const bytes = Buffer.from('{"schemaVersion":1}', "utf16le");
        const text = bytes.toString("utf8");
        expect(text).toContain("\0");
        installFile(bytes);
        expectFileMatchesEvaluator(text, 1);
    });

    it.each(["open", "before-stat", "is-file", "after-stat", "read", "close"] as const)(
        "%s 异常全部固定处理，不读取异常属性或字符串化",
        (stage) => {
            const unsafe = dangerousException(stage !== "is-file");
            const fail = () => {
                throw unsafe.value;
            };
            if (stage === "open") fsMock.openSync.mockImplementationOnce(fail);
            if (stage === "before-stat") fsMock.fstatSync.mockReset().mockImplementation(fail);
            if (stage === "is-file") {
                installFile(Buffer.from("{}", "utf8"), { before: { isFile: fail } });
            }
            if (stage === "after-stat") {
                fsMock.fstatSync.mockReset().mockReturnValueOnce(makeStat(2n));
                fsMock.fstatSync.mockImplementation(fail);
            }
            if (stage === "read") fsMock.readSync.mockImplementationOnce(fail);
            if (stage === "close") fsMock.closeSync.mockImplementationOnce(fail);
            expectFixedReadError();
            expect(unsafe.touched).not.toHaveBeenCalled();
            if (stage === "open") expect(fsMock.fstatSync).not.toHaveBeenCalled();
            if (stage === "before-stat" || stage === "is-file") {
                expect(fsMock.readSync).not.toHaveBeenCalled();
            }
        },
    );

    it("合法短读后途中异常仍固定处理并关闭 fd", () => {
        const bytes = Buffer.from("synthetic-mid-read-error", "utf8");
        installFile(bytes);
        fsMock.readSync.mockImplementationOnce((_, buffer, offset) => {
            buffer.set(bytes.subarray(0, 2), offset);
            return 2;
        });
        fsMock.readSync.mockImplementationOnce(() => {
            throw new Error("synthetic-mid-read-error private-id-731927");
        });
        expectFixedReadError();
        expect(fsMock.readSync).toHaveBeenCalledTimes(2);
        expect(fsMock.readSync.mock.calls[1]?.slice(2)).toEqual([2, 65_535, null]);
        expect(fsMock.fstatSync).toHaveBeenCalledTimes(1);
    });

    it("不支持安全 open 标志时不重试或降级", () => {
        fsMock.openSync.mockImplementationOnce(() => {
            throw new Error("synthetic-unsupported-flag /synthetic/private-path-sentinel.json");
        });
        expectFixedReadError();
        expect(fsMock.openSync).toHaveBeenCalledTimes(1);
        expect(fsMock.readSync).not.toHaveBeenCalled();
    });

    it("关闭失败不得返回读取或诊断成功", () => {
        installFile(Buffer.from(JSON.stringify(syntheticMaterial()), "utf8"));
        fsMock.closeSync.mockImplementationOnce(() => {
            throw "synthetic-close-error private-id-731927";
        });
        expectFixedReadError();
        expect(fsMock.fstatSync).toHaveBeenCalledTimes(2);
    });

    it("读取和关闭同时失败仍只输出固定错误，并且只尝试一次 close", () => {
        const first = dangerousException(true);
        const second = dangerousException(true);
        fsMock.readSync.mockImplementationOnce(() => {
            throw first.value;
        });
        fsMock.closeSync.mockImplementationOnce(() => {
            throw second.value;
        });
        expectFixedReadError();
        expect(first.touched).not.toHaveBeenCalled();
        expect(second.touched).not.toHaveBeenCalled();
    });
});
