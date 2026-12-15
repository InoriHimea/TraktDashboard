import { Buffer } from "node:buffer";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    evaluateRssLifecycleMapping,
    type RssLifecycleMappingReason,
    type RssLifecycleMappingResult,
} from "../services/rss-lifecycle-mapping.js";

type Coverage = "caller-declared-complete" | "partial" | "unknown";
type Context = {
    userNamespace: string | null;
    connectionIdentity: string | null;
    connectionGeneration: number | null;
};
type FeedIdentity = {
    domain: string | null;
    method: "sha256-exact-feed-utf8-v1" | "hmac-sha256-exact-feed-utf8-v1" | "unknown";
};
type Source = {
    composition: "single-list" | "composite" | "unknown";
    batchTag: string | null;
};
type Target = { tmdbId: number; season: number };
type Binding = Target & {
    confirmSingleSeasonFeed: boolean;
    episodeRange: { start: number; end: number } | null;
};
type TaskRow = {
    remoteTaskId: number;
    context: Context;
    source: Source;
    feedIdentity: FeedIdentity;
    feedCoverage: Coverage;
    feedFingerprints: (string | null)[] | null;
    targetBasis: "caller-declared-task-scope" | "local-draft-only" | "unknown";
    targetCoverage: Coverage;
    targets: (Target | null)[] | null;
};
type DraftRow = {
    draftId: number;
    remoteTaskId: number | null;
    context: Context;
    feedIdentity: FeedIdentity;
    feedFingerprint: string | null;
    binding: Binding | null;
};
type Material = {
    schemaVersion: 1;
    subject: { draftId: number; remoteTaskId: number; context: Context };
    feedIdentity: FeedIdentity;
    taskSource: Source;
    callerClaims: {
        allTaskOccurrencesForSubject: Coverage;
        allDraftLinksForSubject: Coverage;
    };
    taskRows: TaskRow[] | null;
    draftRows: DraftRow[] | null;
};
type Change = (input: Material) => void;
type Counts = Omit<NonNullable<RssLifecycleMappingResult["evidence"]>, "claimBasis">;

const digest = "a".repeat(64);
const otherDigest = "b".repeat(64);
const userTag = "c".repeat(64);
const connectionTag = "d".repeat(64);
const domainTag = "e".repeat(64);
const batchTag = "f".repeat(64);
const alternateTag = "1".repeat(64);
const syntheticPrivateText = "SYNTHETIC_ONLY_private_material_not_for_output";
const coverages: Coverage[] = ["caller-declared-complete", "partial", "unknown"];
const oneCounts: Counts = {
    taskRowCount: 1,
    draftRowCount: 1,
    feedOccurrenceCount: 1,
    targetOccurrenceCount: 1,
};
const invalidResult: RssLifecycleMappingResult = {
    outcome: "invalid-input",
    reasons: ["invalid-input"],
    evidence: null,
    readOnly: true,
    executionAllowed: false,
    remoteVerified: false,
    freshness: "unverified",
};

function context(): Context {
    return { userNamespace: userTag, connectionIdentity: connectionTag, connectionGeneration: 7 };
}
function feedIdentity(): FeedIdentity {
    return { domain: domainTag, method: "sha256-exact-feed-utf8-v1" };
}
function source(): Source {
    return { composition: "single-list", batchTag };
}
function target(): Target {
    return { tmdbId: 42, season: 2 };
}
function binding(): Binding {
    return { ...target(), confirmSingleSeasonFeed: true, episodeRange: null };
}
function taskRow(): TaskRow {
    return {
        remoteTaskId: 800123,
        context: context(),
        source: source(),
        feedIdentity: feedIdentity(),
        feedCoverage: "caller-declared-complete",
        feedFingerprints: [digest],
        targetBasis: "caller-declared-task-scope",
        targetCoverage: "caller-declared-complete",
        targets: [target()],
    };
}
function draftRow(): DraftRow {
    return {
        draftId: 12,
        remoteTaskId: 800123,
        context: context(),
        feedIdentity: feedIdentity(),
        feedFingerprint: digest,
        binding: binding(),
    };
}
function fixture(): Material {
    return {
        schemaVersion: 1,
        subject: { draftId: 12, remoteTaskId: 800123, context: context() },
        feedIdentity: feedIdentity(),
        taskSource: source(),
        callerClaims: {
            allTaskOccurrencesForSubject: "caller-declared-complete",
            allDraftLinksForSubject: "caller-declared-complete",
        },
        taskRows: [taskRow()],
        draftRows: [draftRow()],
    };
}
function task(input: Material): TaskRow {
    const row = input.taskRows?.[0];
    if (!row) throw new Error("Synthetic task fixture missing");
    return row;
}
function draft(input: Material): DraftRow {
    const row = input.draftRows?.[0];
    if (!row) throw new Error("Synthetic draft fixture missing");
    return row;
}
function bound(input: Material): Binding {
    const value = draft(input).binding;
    if (!value) throw new Error("Synthetic binding fixture missing");
    return value;
}
function fullFixture(): Material {
    const input = fixture();
    bound(input).episodeRange = { start: 1, end: 1 };
    return input;
}
function expected(
    reasons: RssLifecycleMappingReason[],
    counts: Partial<Counts> = {},
): RssLifecycleMappingResult {
    return {
        outcome:
            reasons.length === 0
                ? "offline-mapping-material-consistent-only"
                : "mapping-material-gaps",
        reasons,
        evidence: { claimBasis: "caller-declared-only", ...oneCounts, ...counts },
        readOnly: true,
        executionAllowed: false,
        remoteVerified: false,
        freshness: "unverified",
    };
}
function expectMaterial(
    input: Material,
    reasons: RssLifecycleMappingReason[],
    counts: Partial<Counts> = {},
): RssLifecycleMappingResult {
    const actual = evaluateRssLifecycleMapping(JSON.stringify(input));
    expect(actual).toEqual(expected(reasons, counts));
    return actual;
}
function expectInvalid(input: unknown): void {
    expect(evaluateRssLifecycleMapping(input)).toEqual(invalidResult);
}
// 只对本文件构造的普通合成对象修改字段，以测试运行时非法输入。
function parentAt(input: unknown, path: string): [Record<string, unknown>, string] {
    const keys = path.split(".");
    const key = keys.pop();
    if (key === undefined) throw new Error("Synthetic path missing");
    let parent: unknown = input;
    for (const part of keys) {
        if (parent === null || typeof parent !== "object") {
            throw new Error("Synthetic path is not an object");
        }
        parent = (parent as Record<string, unknown>)[part];
    }
    if (parent === null || typeof parent !== "object") {
        throw new Error("Synthetic parent is not an object");
    }
    return [parent as Record<string, unknown>, key];
}
function put(input: Material, path: string, value: unknown): void {
    const [parent, key] = parentAt(input, path);
    parent[key] = value;
}
function omit(input: Material, path: string): void {
    const [parent, key] = parentAt(input, path);
    delete parent[key];
}
function reverseKeys(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(reverseKeys);
    if (value !== null && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value)
                .reverse()
                .map(([key, child]) => [key, reverseKeys(child)]),
        );
    }
    return value;
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe("RSS lifecycle mapping wire boundary", () => {
    it("returns only the exact offline, non-executable, redacted result", () => {
        const result = expectMaterial(fixture(), []);
        const text = JSON.stringify(result);
        for (const value of [
            digest,
            userTag,
            connectionTag,
            domainTag,
            batchTag,
            "800123",
            "taskMappings",
            "scopeAtCheck",
            "actions",
            "targets",
        ]) {
            expect(text).not.toContain(value);
        }
    });

    it.each([
        { name: "undefined", value: undefined },
        { name: "null", value: null },
        { name: "boolean", value: true },
        { name: "number", value: 1 },
        { name: "bigint", value: 1n },
        { name: "symbol", value: Symbol("synthetic") },
        { name: "array", value: [] },
        { name: "plain material object", value: fixture() },
    ])("rejects $name instead of coercing or reflecting it", ({ value }) => {
        const parse = vi.spyOn(JSON, "parse");
        expectInvalid(value);
        expect(parse).not.toHaveBeenCalled();
    });

    it("does not access getters, conversion callbacks, or a boxed string", () => {
        const callback = vi.fn((): never => {
            throw new Error(syntheticPrivateText);
        });
        const dangerous = Object.defineProperties(
            {},
            {
                schemaVersion: { get: callback },
                toJSON: { get: callback },
                toString: { get: callback },
                [Symbol.toPrimitive]: { get: callback },
            },
        );
        const boxed = Object.defineProperties(new String(JSON.stringify(fixture())), {
            toJSON: { get: callback },
            toString: { get: callback },
            [Symbol.toPrimitive]: { get: callback },
        });
        expectInvalid(dangerous);
        expectInvalid(boxed);
        expect(callback).not.toHaveBeenCalled();
    });

    it("does not trigger any Proxy trap, including callable and revoked proxies", () => {
        const trap = vi.fn((): never => {
            throw new Error(syntheticPrivateText);
        });
        const handler: ProxyHandler<object> = {
            apply: trap,
            construct: trap,
            defineProperty: trap,
            deleteProperty: trap,
            get: trap,
            getOwnPropertyDescriptor: trap,
            getPrototypeOf: trap,
            has: trap,
            isExtensible: trap,
            ownKeys: trap,
            preventExtensions: trap,
            set: trap,
            setPrototypeOf: trap,
        };
        const revocable = Proxy.revocable({}, handler);
        revocable.revoke();
        expectInvalid(new Proxy({}, handler));
        expectInvalid(new Proxy(() => undefined, handler));
        expectInvalid(revocable.proxy);
        expect(trap).not.toHaveBeenCalled();
    });

    const budgets = [
        { name: "65536 ASCII code units", text: "a".repeat(65_534), parses: true },
        { name: "65537 ASCII code units", text: "a".repeat(65_535), parses: false },
        { name: "65536 UTF8 bytes", text: "é".repeat(32_767), parses: true },
        { name: "65537 UTF8 bytes", text: "é".repeat(32_767) + "a", parses: false },
        { name: "astral UTF8 overflow", text: "\u{10000}".repeat(16_384), parses: false },
    ];
    it.each(budgets)("checks $name before parsing", ({ text, parses }) => {
        // 根字符串随后被 schema 拒绝；spy 区分预算拒绝与已进入解析。
        const wire = JSON.stringify(text);
        const parse = vi.spyOn(JSON, "parse");
        expectInvalid(wire);
        expect(parse).toHaveBeenCalledTimes(parses ? 1 : 0);
        if (parses) expect(parse).toHaveBeenCalledWith(wire);
    });

    it("checks the code-unit limit before even measuring UTF8", () => {
        const wire = "a".repeat(65_537);
        const byteLength = vi.spyOn(Buffer, "byteLength");
        const parse = vi.spyOn(JSON, "parse");
        const result = evaluateRssLifecycleMapping(wire);
        const measurements = byteLength.mock.calls.length;
        const parses = parse.mock.calls.length;
        byteLength.mockRestore();
        expect(result).toEqual(invalidResult);
        expect(measurements).toBe(0);
        expect(parses).toBe(0);
    });

    it("masks parser and internal exceptions without returning their details", () => {
        const wire = JSON.stringify(fixture());
        vi.spyOn(JSON, "parse").mockImplementationOnce((): never => {
            throw new Error(syntheticPrivateText);
        });
        expectInvalid(wire);
        vi.spyOn(Buffer, "byteLength").mockImplementationOnce((): never => {
            throw new Error(syntheticPrivateText);
        });
        expectInvalid(wire);
    });

    const nonRoundTrips: { name: string; change: (wire: string) => string }[] = [
        { name: "leading whitespace", change: (wire) => ` ${wire}` },
        { name: "trailing newline", change: (wire) => `${wire}\n` },
        { name: "interior whitespace", change: (wire) => wire.replace(":1", ": 1") },
        {
            name: "duplicate root member",
            change: (wire) =>
                wire.replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1'),
        },
        {
            name: "duplicate nested member",
            change: (wire) => wire.replace('"draftId":12', '"draftId":12,"draftId":12'),
        },
        {
            name: "escaped duplicate member",
            change: (wire) => wire.replace('"draftId":12', '"draftId":12,"draft\\u0049d":12'),
        },
        {
            name: "escaped unique key",
            change: (wire) => wire.replace('"schemaVersion"', '"schema\\u0056ersion"'),
        },
        {
            name: "escaped digest character",
            change: (wire) => wire.replace(digest, "\\u0061" + "a".repeat(63)),
        },
        { name: "fractional integer spelling", change: (wire) => wire.replace(":1,", ":1.0,") },
        { name: "exponent spelling", change: (wire) => wire.replace(":1,", ":1e0,") },
        {
            name: "negative zero",
            change: (wire) => wire.replace('"season":2', '"season":-0'),
        },
        {
            name: "rounded unsafe integer",
            change: (wire) => wire.replace('"draftId":12', '"draftId":9007199254740993'),
        },
        {
            name: "overflowed number",
            change: (wire) => wire.replace('"draftId":12', '"draftId":1e309'),
        },
    ];
    it.each(nonRoundTrips)("rejects $name, not just malformed JSON", ({ change }) => {
        expectInvalid(change(JSON.stringify(fixture())));
    });

    it.each(["", "{", '{"x":1,}', "undefined", "null", "true", "1", "[]", '"text"'])(
        "rejects malformed or wrong-root JSON %s",
        (wire) => expectInvalid(wire),
    );

    it("allows different JSON.stringify-preserved key orders at every layer", () => {
        expect(evaluateRssLifecycleMapping(JSON.stringify(reverseKeys(fixture())))).toEqual(
            expected([]),
        );
    });

    it("returns a controlled invalid result for deeply nested wire data", () => {
        const wire = "[".repeat(12_000) + "0" + "]".repeat(12_000);
        expectInvalid(wire);
    });

    it("does not reuse caller-mutable result state", () => {
        const first = evaluateRssLifecycleMapping("null");
        first.reasons.push("feed-mismatch");
        expectInvalid("null");
        const valid = expectMaterial(fixture(), []);
        valid.reasons.push("target-mismatch");
        if (valid.evidence) valid.evidence.taskRowCount = 99;
        expectMaterial(fixture(), []);
    });
});

const objectLayers = [
    {
        path: "",
        keys: [
            "schemaVersion",
            "subject",
            "feedIdentity",
            "taskSource",
            "callerClaims",
            "taskRows",
            "draftRows",
        ],
    },
    { path: "subject", keys: ["draftId", "remoteTaskId", "context"] },
    {
        path: "subject.context",
        keys: ["userNamespace", "connectionIdentity", "connectionGeneration"],
    },
    {
        path: "taskRows.0.context",
        keys: ["userNamespace", "connectionIdentity", "connectionGeneration"],
    },
    {
        path: "draftRows.0.context",
        keys: ["userNamespace", "connectionIdentity", "connectionGeneration"],
    },
    { path: "feedIdentity", keys: ["domain", "method"] },
    { path: "taskRows.0.feedIdentity", keys: ["domain", "method"] },
    { path: "draftRows.0.feedIdentity", keys: ["domain", "method"] },
    { path: "taskSource", keys: ["composition", "batchTag"] },
    { path: "taskRows.0.source", keys: ["composition", "batchTag"] },
    {
        path: "callerClaims",
        keys: ["allTaskOccurrencesForSubject", "allDraftLinksForSubject"],
    },
    {
        path: "taskRows.0",
        keys: [
            "remoteTaskId",
            "context",
            "source",
            "feedIdentity",
            "feedCoverage",
            "feedFingerprints",
            "targetBasis",
            "targetCoverage",
            "targets",
        ],
    },
    {
        path: "draftRows.0",
        keys: ["draftId", "remoteTaskId", "context", "feedIdentity", "feedFingerprint", "binding"],
    },
    { path: "taskRows.0.targets.0", keys: ["tmdbId", "season"] },
    {
        path: "draftRows.0.binding",
        keys: ["tmdbId", "season", "confirmSingleSeasonFeed", "episodeRange"],
    },
    { path: "draftRows.0.binding.episodeRange", keys: ["start", "end"] },
];
const requiredFields = objectLayers.flatMap(({ path, keys }) =>
    keys.map((key) => ({ path: path ? `${path}.${key}` : key })),
);
const numericFields = [
    { path: "subject.draftId", max: Number.MAX_SAFE_INTEGER, nullable: false },
    { path: "subject.remoteTaskId", max: 2_147_483_647, nullable: false },
    { path: "subject.context.connectionGeneration", max: Number.MAX_SAFE_INTEGER, nullable: true },
    { path: "taskRows.0.remoteTaskId", max: 2_147_483_647, nullable: false },
    {
        path: "taskRows.0.context.connectionGeneration",
        max: Number.MAX_SAFE_INTEGER,
        nullable: true,
    },
    { path: "taskRows.0.targets.0.tmdbId", max: Number.MAX_SAFE_INTEGER, nullable: false },
    { path: "taskRows.0.targets.0.season", max: 99, nullable: false },
    { path: "draftRows.0.draftId", max: Number.MAX_SAFE_INTEGER, nullable: false },
    { path: "draftRows.0.remoteTaskId", max: 2_147_483_647, nullable: true },
    {
        path: "draftRows.0.context.connectionGeneration",
        max: Number.MAX_SAFE_INTEGER,
        nullable: true,
    },
    { path: "draftRows.0.binding.tmdbId", max: Number.MAX_SAFE_INTEGER, nullable: false },
    { path: "draftRows.0.binding.season", max: 99, nullable: false },
    { path: "draftRows.0.binding.episodeRange.start", max: 9_999, nullable: false },
    { path: "draftRows.0.binding.episodeRange.end", max: 9_999, nullable: false },
];
const fingerprintPaths = [
    "subject.context.userNamespace",
    "subject.context.connectionIdentity",
    "taskRows.0.context.userNamespace",
    "taskRows.0.context.connectionIdentity",
    "draftRows.0.context.userNamespace",
    "draftRows.0.context.connectionIdentity",
    "feedIdentity.domain",
    "taskRows.0.feedIdentity.domain",
    "draftRows.0.feedIdentity.domain",
    "taskSource.batchTag",
    "taskRows.0.source.batchTag",
    "taskRows.0.feedFingerprints.0",
    "draftRows.0.feedFingerprint",
];

describe("RSS lifecycle mapping strict schema", () => {
    it.each(
        objectLayers.flatMap((layer) =>
            [
                "unexpected",
                "__proto__",
                "constructor",
                "prototype",
                "toString",
                "hasOwnProperty",
                "toJSON",
            ].map((key) => ({ ...layer, key })),
        ),
    )("rejects unknown '$key' at '$path'", ({ path, key }) => {
        const input = fullFixture();
        const [parent] = parentAt(input, path ? `${path}.${key}` : key);
        Object.defineProperty(parent, key, {
            value: syntheticPrivateText,
            enumerable: true,
            configurable: true,
            writable: true,
        });
        expectInvalid(JSON.stringify(input));
    });

    it.each(requiredFields)("requires $path even when its value may be null", ({ path }) => {
        const input = fullFixture();
        omit(input, path);
        expectInvalid(JSON.stringify(input));
    });

    it("rejects shared binding metadata in the narrow projection", () => {
        const input = fixture();
        put(input, "draftRows.0.binding.title", syntheticPrivateText);
        expectInvalid(JSON.stringify(input));
    });

    it("rejects __proto__ members as unknown data without treating them as metadata", () => {
        const wire = JSON.stringify(fixture());
        expectInvalid(wire.replace('{"schemaVersion"', '{"__proto__":{},"schemaVersion"'));
        expectInvalid(wire.replace('"context":{', '"context":{"__proto__":{},'));
    });

    it.each(numericFields)("enforces numeric bounds and no coercion at $path", (field) => {
        const badValues: unknown[] = [0, -1, 1.5, field.max + 1, "1", true, {}, []];
        if (!field.nullable) badValues.push(null);
        for (const value of badValues) {
            const input = fullFixture();
            put(input, field.path, value);
            expectInvalid(JSON.stringify(input));
        }
        for (const value of [1, field.max]) {
            const input = fullFixture();
            if (field.path.startsWith("draftRows.0.binding.episodeRange.")) {
                bound(input).episodeRange = { start: value, end: value };
            } else {
                put(input, field.path, value);
            }
            expect(evaluateRssLifecycleMapping(JSON.stringify(input)).outcome).not.toBe(
                "invalid-input",
            );
        }
    });

    it.each(fingerprintPaths)("validates exact F length and lowercase format at %s", (path) => {
        // $ 可在末尾换行前匹配；每个 F 位置都必须另有恰好 64 字符的约束。
        const badValues = [
            "A".repeat(64),
            `${digest}\n`,
            `${digest}\r\n`,
            digest + String.fromCodePoint(0x2028),
            digest + String.fromCodePoint(0x2029),
        ];
        for (const value of badValues) {
            const input = fixture();
            put(input, path, value);
            expectInvalid(JSON.stringify(input));
        }
    });

    const invalidFingerprints: unknown[] = [
        "",
        "a".repeat(63),
        "a".repeat(65),
        "g".repeat(64),
        ` ${digest}`,
        `${digest} `,
        123,
        true,
        {},
        [],
    ];
    it.each(invalidFingerprints.map((value) => ({ value })))(
        "rejects non-F digest value $value without trimming or coercion",
        ({ value }) => {
            const input = fixture();
            put(input, "taskRows.0.feedFingerprints.0", value);
            expectInvalid(JSON.stringify(input));
        },
    );

    it.each([
        "schemaVersion",
        "feedIdentity.method",
        "taskRows.0.feedIdentity.method",
        "draftRows.0.feedIdentity.method",
        "taskSource.composition",
        "taskRows.0.source.composition",
        "callerClaims.allTaskOccurrencesForSubject",
        "callerClaims.allDraftLinksForSubject",
        "taskRows.0.feedCoverage",
        "taskRows.0.targetCoverage",
        "taskRows.0.targetBasis",
        "draftRows.0.binding.confirmSingleSeasonFeed",
    ])("does not coerce or default scalar %s", (path) => {
        for (const value of ["invalid-enum", null, 0, {}, []]) {
            const input = fixture();
            put(input, path, value);
            expectInvalid(JSON.stringify(input));
        }
    });

    it.each(objectLayers.filter(({ path }) => path !== ""))(
        "does not coerce an object at $path",
        ({ path }) => {
            for (const value of ["{}", [], true]) {
                const input = fullFixture();
                put(input, path, value);
                expectInvalid(JSON.stringify(input));
            }
        },
    );

    it.each(["taskRows", "draftRows"])("does not allow null row slots in %s", (path) => {
        const input = fixture();
        put(input, path, [null]);
        expectInvalid(JSON.stringify(input));
    });

    it.each(["taskRows", "draftRows", "taskRows.0.feedFingerprints", "taskRows.0.targets"])(
        "does not coerce an array at %s",
        (path) => {
            for (const value of ["[]", {}, 1]) {
                const input = fixture();
                put(input, path, value);
                expectInvalid(JSON.stringify(input));
            }
        },
    );

    it.each([
        { start: 1, end: 1 },
        { start: 1, end: 200 },
        { start: 9_800, end: 9_999 },
    ])("accepts valid range $start..$end only as out-of-scope material", (range) => {
        const input = fixture();
        bound(input).episodeRange = range;
        expectMaterial(input, ["episode-range-out-of-scope"]);
    });

    it.each([
        { start: 1, end: 201 },
        { start: 2, end: 1 },
        { start: 0, end: 1 },
        { start: 9_999, end: 10_000 },
    ])("rejects malformed range $start..$end structurally", (range) => {
        const input = fixture();
        bound(input).episodeRange = range;
        expectInvalid(JSON.stringify(input));
    });

    it("allows exactly 64 raw task rows without deduplicating them", () => {
        const input = fixture();
        input.taskRows = Array.from({ length: 64 }, taskRow);
        expectMaterial(
            input,
            [
                "task-row-count-not-one",
                "duplicate-task-id",
                "feed-count-not-one",
                "duplicate-feed-occurrence",
                "target-count-not-one",
                "duplicate-target-occurrence",
            ],
            { taskRowCount: 64, feedOccurrenceCount: 64, targetOccurrenceCount: 64 },
        );
    });

    it("allows exactly 64 raw draft rows without deduplicating them", () => {
        const input = fixture();
        input.draftRows = Array.from({ length: 64 }, draftRow);
        expectMaterial(input, ["draft-link-count-not-one", "duplicate-draft-id"], {
            draftRowCount: 64,
        });
    });

    it.each(["taskRows", "draftRows"])("rejects 65 rows in %s under the wire budget", (path) => {
        const input = fixture();
        const rows = Array.from({ length: 65 }, () =>
            path === "taskRows" ? taskRow() : draftRow(),
        );
        put(input, path, rows);
        const wire = JSON.stringify(input);
        expect(Buffer.byteLength(wire, "utf8")).toBeLessThanOrEqual(65_536);
        expectInvalid(wire);
    });

    it.each([
        { key: "feedFingerprints", countKey: "feedOccurrenceCount" },
        { key: "targets", countKey: "targetOccurrenceCount" },
    ] as const)("accepts 16 but not 17 raw $key slots", ({ key, countKey }) => {
        const input = fixture();
        const value = key === "feedFingerprints" ? digest : target();
        put(
            input,
            `taskRows.0.${key}`,
            Array.from({ length: 16 }, () => value),
        );
        const reasons: RssLifecycleMappingReason[] =
            key === "feedFingerprints"
                ? ["feed-count-not-one", "duplicate-feed-occurrence"]
                : ["target-count-not-one", "duplicate-target-occurrence"];
        const counts: Counts = { ...oneCounts };
        counts[countKey] = 16;
        expectMaterial(input, reasons, counts);
        put(
            input,
            `taskRows.0.${key}`,
            Array.from({ length: 17 }, () => value),
        );
        expectInvalid(JSON.stringify(input));
    });
});

const topCoverageCases = coverages.flatMap((taskClaim) =>
    coverages.flatMap((draftClaim) =>
        [true, false].flatMap((tasksKnown) =>
            [true, false].map((draftsKnown) => ({
                taskClaim,
                draftClaim,
                tasksKnown,
                draftsKnown,
            })),
        ),
    ),
);
const fieldCollections = [
    {
        key: "feedFingerprints",
        coverageKey: "feedCoverage",
        unknownReason: "feeds-unknown",
        countReason: "feed-count-not-one",
        countKey: "feedOccurrenceCount",
    },
    {
        key: "targets",
        coverageKey: "targetCoverage",
        unknownReason: "task-targets-unknown",
        countReason: "target-count-not-one",
        countKey: "targetOccurrenceCount",
    },
] as const;
const fieldCoverageCases = fieldCollections.flatMap((field) =>
    coverages.flatMap((claim) =>
        ["null", "empty", "null-slot", "known", "mixed"].map((state) => ({
            ...field,
            claim,
            state,
        })),
    ),
);

describe("RSS lifecycle mapping coverage and nullable materials", () => {
    it.each(topCoverageCases)(
        "claims $taskClaim/$draftClaim with known rows $tasksKnown/$draftsKnown",
        ({ taskClaim, draftClaim, tasksKnown, draftsKnown }) => {
            const input = fixture();
            input.callerClaims.allTaskOccurrencesForSubject = taskClaim;
            input.callerClaims.allDraftLinksForSubject = draftClaim;
            if (!tasksKnown) input.taskRows = null;
            if (!draftsKnown) input.draftRows = null;
            const reasons: RssLifecycleMappingReason[] = [];
            if (!tasksKnown) reasons.push("task-rows-unknown");
            if (!draftsKnown) reasons.push("draft-rows-unknown");
            if (
                taskClaim !== "caller-declared-complete" ||
                draftClaim !== "caller-declared-complete"
            ) {
                reasons.push("coverage-not-caller-declared-complete");
            }
            if (
                (taskClaim === "caller-declared-complete" && !tasksKnown) ||
                (draftClaim === "caller-declared-complete" && !draftsKnown)
            ) {
                reasons.push("coverage-data-conflict");
            }
            expectMaterial(input, reasons, {
                taskRowCount: tasksKnown ? 1 : null,
                draftRowCount: draftsKnown ? 1 : null,
                feedOccurrenceCount: tasksKnown ? 1 : null,
                targetOccurrenceCount: tasksKnown ? 1 : null,
            });
        },
    );

    it.each(coverages)("keeps empty row sets distinct from unknown with claim %s", (claim) => {
        const input = fixture();
        input.taskRows = [];
        input.draftRows = [];
        input.callerClaims.allTaskOccurrencesForSubject = claim;
        input.callerClaims.allDraftLinksForSubject = claim;
        const reasons: RssLifecycleMappingReason[] = [];
        if (claim !== "caller-declared-complete") {
            reasons.push("coverage-not-caller-declared-complete");
        }
        reasons.push("task-row-count-not-one", "draft-link-count-not-one");
        reasons.push("feed-count-not-one", "target-count-not-one");
        expectMaterial(input, reasons, {
            taskRowCount: 0,
            draftRowCount: 0,
            feedOccurrenceCount: 0,
            targetOccurrenceCount: 0,
        });
    });

    it.each(fieldCoverageCases)(
        "$key coverage $claim with $state slots",
        ({ key, coverageKey, unknownReason, countReason, countKey, claim, state }) => {
            const input = fixture();
            const known = key === "feedFingerprints" ? digest : target();
            const slots =
                state === "null"
                    ? null
                    : state === "empty"
                      ? []
                      : state === "null-slot"
                        ? [null]
                        : state === "known"
                          ? [known]
                          : [known, null];
            put(input, `taskRows.0.${key}`, slots);
            task(input)[coverageKey] = claim;
            const unknown = state === "null" || state === "null-slot" || state === "mixed";
            const reasons: RssLifecycleMappingReason[] = [];
            if (claim !== "caller-declared-complete") {
                reasons.push("coverage-not-caller-declared-complete");
            } else if (unknown) {
                reasons.push("coverage-data-conflict");
            }
            if (unknown) reasons.push(unknownReason);
            const count = slots === null ? null : slots.length;
            if (count !== null && count !== 1) reasons.push(countReason);
            const counts: Counts = { ...oneCounts };
            counts[countKey] = count;
            expectMaterial(input, reasons, counts);
        },
    );

    it.each(coverages)(
        "does not invent coverage conflict for a null draft Feed with %s",
        (claim) => {
            const input = fixture();
            draft(input).feedFingerprint = null;
            input.callerClaims.allDraftLinksForSubject = claim;
            const reasons: RssLifecycleMappingReason[] =
                claim === "caller-declared-complete"
                    ? ["feeds-unknown"]
                    : ["coverage-not-caller-declared-complete", "feeds-unknown"];
            expectMaterial(input, reasons);
        },
    );

    it("does not fill task scope from an otherwise matching local draft", () => {
        const input = fixture();
        task(input).targetBasis = "unknown";
        task(input).targetCoverage = "unknown";
        task(input).targets = null;
        expectMaterial(
            input,
            [
                "coverage-not-caller-declared-complete",
                "task-targets-unknown",
                "target-basis-unavailable",
            ],
            { targetOccurrenceCount: null },
        );
    });

    it.each(["local-draft-only", "unknown"] as const)(
        "does not accept %s as caller-declared task scope",
        (basis) => {
            const input = fixture();
            task(input).targetBasis = basis;
            expectMaterial(input, ["target-basis-unavailable"]);
        },
    );

    it("does not sum partially known task fields or pick just the matching task row", () => {
        const input = fixture();
        const unknown = taskRow();
        unknown.remoteTaskId = 800124;
        unknown.feedFingerprints = null;
        unknown.targets = null;
        input.taskRows = [taskRow(), unknown];
        const result = expectMaterial(
            input,
            [
                "coverage-data-conflict",
                "task-row-count-not-one",
                "subject-mismatch",
                "feeds-unknown",
                "task-targets-unknown",
            ],
            { taskRowCount: 2, feedOccurrenceCount: null, targetOccurrenceCount: null },
        );
        input.taskRows.reverse();
        expect(evaluateRssLifecycleMapping(JSON.stringify(input))).toEqual(result);
    });

    it("still checks known occurrences when an earlier task field is null", () => {
        const input = fixture();
        const missing = taskRow();
        missing.feedFingerprints = null;
        missing.targets = null;
        const known = taskRow();
        known.feedFingerprints = [digest, digest];
        known.targets = [target(), target(), { tmdbId: 42, season: 3 }, { tmdbId: 43, season: 1 }];
        input.taskRows = [missing, known];
        expectMaterial(
            input,
            [
                "coverage-data-conflict",
                "task-row-count-not-one",
                "duplicate-task-id",
                "feeds-unknown",
                "duplicate-feed-occurrence",
                "task-targets-unknown",
                "duplicate-target-occurrence",
                "multiple-works",
                "multiple-seasons",
            ],
            { taskRowCount: 2, feedOccurrenceCount: null, targetOccurrenceCount: null },
        );
    });

    it("checks every linked draft rather than ignoring a later null Feed or binding", () => {
        const input = fixture();
        const other = draftRow();
        other.draftId = 13;
        other.feedFingerprint = null;
        other.binding = null;
        input.draftRows = [draftRow(), other];
        expectMaterial(
            input,
            [
                "draft-link-count-not-one",
                "subject-mismatch",
                "feeds-unknown",
                "draft-binding-unknown",
            ],
            { draftRowCount: 2 },
        );
    });

    it.each([
        {
            name: "null binding",
            change: (input: Material) => {
                draft(input).binding = null;
            },
            reasons: ["draft-binding-unknown"],
        },
        {
            name: "unconfirmed season",
            change: (input: Material) => {
                bound(input).confirmSingleSeasonFeed = false;
            },
            reasons: ["single-season-unconfirmed"],
        },
        {
            name: "valid but non-null range",
            change: (input: Material) => {
                bound(input).episodeRange = { start: 1, end: 1 };
            },
            reasons: ["episode-range-out-of-scope"],
        },
        {
            name: "unlinked draft",
            change: (input: Material) => {
                draft(input).remoteTaskId = null;
            },
            reasons: ["subject-mismatch"],
        },
    ] satisfies { name: string; change: Change; reasons: RssLifecycleMappingReason[] }[])(
        "reports $name without repairing it",
        ({ change, reasons }) => {
            const input = fixture();
            change(input);
            expectMaterial(input, reasons);
        },
    );
});

const contextPaths = [
    "subject.context.userNamespace",
    "subject.context.connectionIdentity",
    "subject.context.connectionGeneration",
    "taskRows.0.context.userNamespace",
    "taskRows.0.context.connectionIdentity",
    "taskRows.0.context.connectionGeneration",
    "draftRows.0.context.userNamespace",
    "draftRows.0.context.connectionIdentity",
    "draftRows.0.context.connectionGeneration",
];
const identityPaths = ["feedIdentity", "taskRows.0.feedIdentity", "draftRows.0.feedIdentity"];
const sourcePaths = ["taskSource", "taskRows.0.source"];

describe("RSS lifecycle mapping declared identity and source", () => {
    it.each(contextPaths)("keeps unknown and differing context at %s separate", (path) => {
        const missing = fixture();
        put(missing, path, null);
        expectMaterial(missing, ["context-unknown"]);
        const changed = fixture();
        put(changed, path, path.endsWith("connectionGeneration") ? 8 : alternateTag);
        expectMaterial(changed, ["context-mismatch"]);
    });

    it.each(["userNamespace", "connectionIdentity", "connectionGeneration"] as const)(
        "checks every known %s even with an unknown subject component",
        (component) => {
            const input = fixture();
            input.subject.context[component] = null;
            put(
                input,
                `draftRows.0.context.${component}`,
                component === "connectionGeneration" ? 8 : alternateTag,
            );
            expectMaterial(input, ["context-unknown", "context-mismatch"]);
        },
    );

    it("does not infer historical context from identical current IDs", () => {
        const input = fixture();
        task(input).context = {
            userNamespace: null,
            connectionIdentity: null,
            connectionGeneration: null,
        };
        draft(input).context = {
            userNamespace: null,
            connectionIdentity: null,
            connectionGeneration: null,
        };
        expectMaterial(input, ["context-unknown"]);
    });

    it.each(identityPaths)("checks both identity components at %s", (path) => {
        const cases = [
            { key: "domain", value: null, reason: "feed-identity-unknown" },
            { key: "method", value: "unknown", reason: "feed-identity-unknown" },
            { key: "domain", value: alternateTag, reason: "feed-identity-mismatch" },
            {
                key: "method",
                value: "hmac-sha256-exact-feed-utf8-v1",
                reason: "feed-identity-mismatch",
            },
        ] satisfies { key: string; value: unknown; reason: RssLifecycleMappingReason }[];
        for (const { key, value, reason } of cases) {
            const input = fixture();
            put(input, `${path}.${key}`, value);
            expectMaterial(input, [reason]);
        }
    });

    it.each(["domain", "method"] as const)(
        "reports both unknown and conflicting known Feed identity %s",
        (component) => {
            const input = fixture();
            put(input, `feedIdentity.${component}`, component === "domain" ? null : "unknown");
            put(
                input,
                `draftRows.0.feedIdentity.${component}`,
                component === "domain" ? alternateTag : "hmac-sha256-exact-feed-utf8-v1",
            );
            expectMaterial(input, ["feed-identity-unknown", "feed-identity-mismatch"]);
        },
    );

    it("accepts consistent declared HMAC identity but never authenticates it", () => {
        const input = fixture();
        input.feedIdentity.method = "hmac-sha256-exact-feed-utf8-v1";
        task(input).feedIdentity.method = "hmac-sha256-exact-feed-utf8-v1";
        draft(input).feedIdentity.method = "hmac-sha256-exact-feed-utf8-v1";
        expectMaterial(input, []);
        draft(input).feedFingerprint = otherDigest;
        expectMaterial(input, ["feed-mismatch"]);
    });

    it.each([
        { component: "domain", value: null, reason: "feed-identity-unknown" },
        { component: "domain", value: alternateTag, reason: "feed-identity-mismatch" },
        { component: "method", value: "unknown", reason: "feed-identity-unknown" },
        {
            component: "method",
            value: "hmac-sha256-exact-feed-utf8-v1",
            reason: "feed-identity-mismatch",
        },
    ] satisfies {
        component: string;
        value: unknown;
        reason: RssLifecycleMappingReason;
    }[])(
        "does not compare duplicate digests when $component is $value",
        ({ component, value, reason }) => {
            const input = fixture();
            task(input).feedFingerprints = [digest, digest];
            put(input, `draftRows.0.feedIdentity.${component}`, value);
            expectMaterial(input, [reason, "feed-count-not-one"], { feedOccurrenceCount: 2 });
        },
    );

    it("keeps fingerprint occurrence diagnostics separate from missing context", () => {
        const input = fixture();
        input.subject.context.userNamespace = null;
        task(input).feedFingerprints = [digest, digest];
        expectMaterial(
            input,
            ["context-unknown", "feed-count-not-one", "duplicate-feed-occurrence"],
            { feedOccurrenceCount: 2 },
        );
    });

    it.each(sourcePaths)("checks every source component at %s", (path) => {
        const cases = [
            { key: "composition", value: "composite", reason: "source-composition-unsupported" },
            { key: "composition", value: "unknown", reason: "source-composition-unsupported" },
            { key: "batchTag", value: null, reason: "source-batch-unknown" },
            { key: "batchTag", value: alternateTag, reason: "source-batch-mismatch" },
        ] satisfies { key: string; value: unknown; reason: RssLifecycleMappingReason }[];
        for (const { key, value, reason } of cases) {
            const input = fixture();
            put(input, `${path}.${key}`, value);
            expectMaterial(input, [reason]);
        }
    });

    it("does not treat two unknown source tags as a known shared batch", () => {
        const input = fixture();
        input.taskSource.batchTag = null;
        task(input).source.batchTag = null;
        expectMaterial(input, ["source-batch-unknown"]);
    });

    it("does not treat matching unknown Feed domains and methods as known identity", () => {
        const input = fixture();
        input.feedIdentity = { domain: null, method: "unknown" };
        task(input).feedIdentity = { domain: null, method: "unknown" };
        draft(input).feedIdentity = { domain: null, method: "unknown" };
        expectMaterial(input, ["feed-identity-unknown"]);
    });
});

describe("RSS lifecycle mapping raw occurrences and targets", () => {
    it("does not deduplicate identical task rows into one mapping", () => {
        const input = fixture();
        input.taskRows = [taskRow(), taskRow()];
        expectMaterial(
            input,
            [
                "task-row-count-not-one",
                "duplicate-task-id",
                "feed-count-not-one",
                "duplicate-feed-occurrence",
                "target-count-not-one",
                "duplicate-target-occurrence",
            ],
            { taskRowCount: 2, feedOccurrenceCount: 2, targetOccurrenceCount: 2 },
        );
    });

    it("does not deduplicate identical draft links into one mapping", () => {
        const input = fixture();
        input.draftRows = [draftRow(), draftRow()];
        expectMaterial(input, ["draft-link-count-not-one", "duplicate-draft-id"], {
            draftRowCount: 2,
        });
    });

    it("reports numeric duplicate IDs even when their declared contexts differ", () => {
        const input = fixture();
        const otherTask = taskRow();
        const otherDraft = draftRow();
        otherTask.context.userNamespace = alternateTag;
        otherDraft.context.connectionGeneration = 8;
        input.taskRows = [taskRow(), otherTask];
        input.draftRows = [draftRow(), otherDraft];
        expectMaterial(
            input,
            [
                "context-mismatch",
                "task-row-count-not-one",
                "draft-link-count-not-one",
                "duplicate-task-id",
                "duplicate-draft-id",
                "feed-count-not-one",
                "duplicate-feed-occurrence",
                "target-count-not-one",
                "duplicate-target-occurrence",
            ],
            {
                taskRowCount: 2,
                draftRowCount: 2,
                feedOccurrenceCount: 2,
                targetOccurrenceCount: 2,
            },
        );
    });

    it.each(["taskRows.0.remoteTaskId", "draftRows.0.draftId", "draftRows.0.remoteTaskId"])(
        "does not select around a mismatching subject ID at %s",
        (path) => {
            const input = fixture();
            put(input, path, 101);
            expectMaterial(input, ["subject-mismatch"]);
        },
    );

    it("reports different linked draft IDs instead of calling them duplicate IDs", () => {
        const input = fixture();
        const other = draftRow();
        other.draftId = 13;
        input.draftRows = [draftRow(), other];
        expectMaterial(input, ["draft-link-count-not-one", "subject-mismatch"], {
            draftRowCount: 2,
        });
    });

    it("counts distinct Feed values as multiple occurrences", () => {
        const input = fixture();
        task(input).feedFingerprints = [digest, otherDigest];
        expectMaterial(input, ["feed-count-not-one"], { feedOccurrenceCount: 2 });
    });

    it.each([
        {
            name: "duplicate target",
            values: [target(), target()],
            reasons: ["duplicate-target-occurrence"],
        },
        {
            name: "different works sharing a season",
            values: [target(), { tmdbId: 43, season: 2 }],
            reasons: ["multiple-works"],
        },
        {
            name: "different works with different seasons",
            values: [target(), { tmdbId: 43, season: 3 }],
            reasons: ["multiple-works"],
        },
        {
            name: "two seasons of one work",
            values: [target(), { tmdbId: 42, season: 3 }],
            reasons: ["multiple-seasons"],
        },
        {
            name: "duplicates, works, and seasons",
            values: [target(), target(), { tmdbId: 42, season: 3 }, { tmdbId: 43, season: 1 }],
            reasons: ["duplicate-target-occurrence", "multiple-works", "multiple-seasons"],
        },
    ] satisfies { name: string; values: Target[]; reasons: RssLifecycleMappingReason[] }[])(
        "diagnoses $name using all explicit target occurrences",
        ({ values, reasons }) => {
            const input = fixture();
            task(input).targets = values;
            expectMaterial(input, ["target-count-not-one", ...reasons], {
                targetOccurrenceCount: values.length,
            });
        },
    );

    it("diagnoses explicit target annotations even when their basis is unavailable", () => {
        const input = fixture();
        task(input).targetBasis = "local-draft-only";
        task(input).targets = [target(), target(), { tmdbId: 42, season: 3 }];
        expectMaterial(
            input,
            [
                "target-basis-unavailable",
                "target-count-not-one",
                "duplicate-target-occurrence",
                "multiple-seasons",
            ],
            { targetOccurrenceCount: 3 },
        );
    });

    it("does not deduplicate equal targets across separate task rows", () => {
        const input = fixture();
        const second = taskRow();
        second.remoteTaskId = 800124;
        second.feedFingerprints = [otherDigest];
        input.taskRows = [taskRow(), second];
        expectMaterial(
            input,
            [
                "task-row-count-not-one",
                "subject-mismatch",
                "feed-count-not-one",
                "target-count-not-one",
                "duplicate-target-occurrence",
            ],
            { taskRowCount: 2, feedOccurrenceCount: 2, targetOccurrenceCount: 2 },
        );
    });
});

const comparisonGates: { name: string; change: Change; reasons: RssLifecycleMappingReason[] }[] = [
    {
        name: "subject task ID",
        change: (input) => {
            task(input).remoteTaskId = 101;
        },
        reasons: ["subject-mismatch"],
    },
    {
        name: "subject draft ID",
        change: (input) => {
            draft(input).draftId = 101;
        },
        reasons: ["subject-mismatch"],
    },
    {
        name: "unknown draft task link",
        change: (input) => {
            draft(input).remoteTaskId = null;
        },
        reasons: ["subject-mismatch"],
    },
    {
        name: "unknown context",
        change: (input) => {
            draft(input).context.userNamespace = null;
        },
        reasons: ["context-unknown"],
    },
    {
        name: "cross-user context",
        change: (input) => {
            draft(input).context.userNamespace = alternateTag;
        },
        reasons: ["context-mismatch"],
    },
    {
        name: "cross-connection context",
        change: (input) => {
            task(input).context.connectionIdentity = alternateTag;
        },
        reasons: ["context-mismatch"],
    },
    {
        name: "cross-generation context",
        change: (input) => {
            task(input).context.connectionGeneration = 8;
        },
        reasons: ["context-mismatch"],
    },
    {
        name: "unknown identity domain",
        change: (input) => {
            input.feedIdentity.domain = null;
        },
        reasons: ["feed-identity-unknown"],
    },
    {
        name: "different identity domain",
        change: (input) => {
            task(input).feedIdentity.domain = alternateTag;
        },
        reasons: ["feed-identity-mismatch"],
    },
    {
        name: "unknown identity method",
        change: (input) => {
            draft(input).feedIdentity.method = "unknown";
        },
        reasons: ["feed-identity-unknown"],
    },
    {
        name: "different identity method",
        change: (input) => {
            task(input).feedIdentity.method = "hmac-sha256-exact-feed-utf8-v1";
        },
        reasons: ["feed-identity-mismatch"],
    },
    {
        name: "composite source",
        change: (input) => {
            input.taskSource.composition = "composite";
        },
        reasons: ["source-composition-unsupported"],
    },
    {
        name: "unknown source composition",
        change: (input) => {
            task(input).source.composition = "unknown";
        },
        reasons: ["source-composition-unsupported"],
    },
    {
        name: "unknown batch",
        change: (input) => {
            input.taskSource.batchTag = null;
        },
        reasons: ["source-batch-unknown"],
    },
    {
        name: "different batch",
        change: (input) => {
            task(input).source.batchTag = alternateTag;
        },
        reasons: ["source-batch-mismatch"],
    },
];

describe("RSS lifecycle mapping unique cross-checks", () => {
    it.each([
        {
            name: "Feed",
            change: (input: Material) => {
                draft(input).feedFingerprint = otherDigest;
            },
            reasons: ["feed-mismatch"],
        },
        {
            name: "work",
            change: (input: Material) => {
                bound(input).tmdbId = 43;
            },
            reasons: ["target-mismatch"],
        },
        {
            name: "season",
            change: (input: Material) => {
                bound(input).season = 3;
            },
            reasons: ["target-mismatch"],
        },
        {
            name: "Feed and target",
            change: (input: Material) => {
                draft(input).feedFingerprint = otherDigest;
                bound(input).tmdbId = 43;
            },
            reasons: ["feed-mismatch", "target-mismatch"],
        },
    ] satisfies { name: string; change: Change; reasons: RssLifecycleMappingReason[] }[])(
        "reports a unique known $name mismatch",
        ({ change, reasons }) => {
            const input = fixture();
            change(input);
            expectMaterial(input, reasons);
        },
    );

    it.each(comparisonGates)("does not cross-compare through $name", ({ change, reasons }) => {
        const input = fixture();
        draft(input).feedFingerprint = otherDigest;
        bound(input).tmdbId = 43;
        change(input);
        expectMaterial(input, reasons);
    });

    it("does not pick a matching Feed or target slot from multiple candidates", () => {
        const input = fixture();
        task(input).feedFingerprints = [otherDigest, digest];
        task(input).targets = [{ tmdbId: 43, season: 2 }, target()];
        expectMaterial(input, ["feed-count-not-one", "target-count-not-one", "multiple-works"], {
            feedOccurrenceCount: 2,
            targetOccurrenceCount: 2,
        });
    });

    it("does not compare the first row of non-unique drafts", () => {
        const input = fixture();
        const different = draftRow();
        different.feedFingerprint = otherDigest;
        different.binding = { ...binding(), tmdbId: 43 };
        input.draftRows = [different, draftRow()];
        expectMaterial(input, ["draft-link-count-not-one", "duplicate-draft-id"], {
            draftRowCount: 2,
        });
    });

    it("does not compare the first task row even if later task fields are empty", () => {
        const input = fixture();
        const second = taskRow();
        second.feedFingerprints = [];
        second.targets = [];
        input.taskRows = [taskRow(), second];
        draft(input).feedFingerprint = otherDigest;
        bound(input).tmdbId = 43;
        expectMaterial(input, ["task-row-count-not-one", "duplicate-task-id"], { taskRowCount: 2 });
    });

    it("checks unique targets independently of an unknown draft Feed", () => {
        const input = fixture();
        draft(input).feedFingerprint = null;
        bound(input).tmdbId = 43;
        expectMaterial(input, ["feeds-unknown", "target-mismatch"]);
    });

    it("checks Feed independently of binding and target basis", () => {
        const input = fixture();
        draft(input).feedFingerprint = otherDigest;
        draft(input).binding = null;
        expectMaterial(input, ["draft-binding-unknown", "feed-mismatch"]);
        draft(input).binding = { ...binding(), tmdbId: 43 };
        task(input).targetBasis = "local-draft-only";
        expectMaterial(input, ["target-basis-unavailable", "feed-mismatch"]);
    });

    it("does not let incomplete coverage hide otherwise comparable mismatches", () => {
        const input = fixture();
        input.callerClaims.allDraftLinksForSubject = "partial";
        task(input).feedCoverage = "unknown";
        task(input).targetCoverage = "partial";
        draft(input).feedFingerprint = otherDigest;
        bound(input).season = 3;
        expectMaterial(input, [
            "coverage-not-caller-declared-complete",
            "feed-mismatch",
            "target-mismatch",
        ]);
    });

    it("reports binding caveats without hiding a unique explicit target mismatch", () => {
        const input = fixture();
        bound(input).tmdbId = 43;
        bound(input).confirmSingleSeasonFeed = false;
        bound(input).episodeRange = { start: 1, end: 2 };
        expectMaterial(input, [
            "single-season-unconfirmed",
            "episode-range-out-of-scope",
            "target-mismatch",
        ]);
    });
});

function conflictingFixture(): Material {
    const input = fixture();
    const first = taskRow();
    first.feedFingerprints = [digest, otherDigest, digest, null];
    first.targets = [
        target(),
        { tmdbId: 42, season: 3 },
        { tmdbId: 43, season: 1 },
        target(),
        null,
    ];
    const second = taskRow();
    second.remoteTaskId = 800124;
    second.context.userNamespace = alternateTag;
    second.context.connectionGeneration = null;
    second.source.batchTag = alternateTag;
    second.feedCoverage = "partial";
    second.targetBasis = "unknown";
    const third = taskRow();
    third.source.composition = "composite";
    third.source.batchTag = null;
    input.taskRows = [first, second, third];
    const firstDraft = draftRow();
    firstDraft.binding = {
        ...binding(),
        confirmSingleSeasonFeed: false,
        episodeRange: { start: 1, end: 2 },
    };
    const secondDraft = draftRow();
    secondDraft.feedFingerprint = null;
    secondDraft.binding = null;
    const thirdDraft = draftRow();
    thirdDraft.draftId = 13;
    thirdDraft.remoteTaskId = 800124;
    input.draftRows = [firstDraft, secondDraft, thirdDraft];
    return input;
}

describe("RSS lifecycle mapping stable diagnostic output", () => {
    it("orders and deduplicates all observed reasons without rewriting raw cardinality", () => {
        const input = conflictingFixture();
        const result = expectMaterial(
            input,
            [
                "coverage-not-caller-declared-complete",
                "coverage-data-conflict",
                "context-unknown",
                "context-mismatch",
                "source-composition-unsupported",
                "source-batch-unknown",
                "source-batch-mismatch",
                "task-row-count-not-one",
                "draft-link-count-not-one",
                "duplicate-task-id",
                "duplicate-draft-id",
                "subject-mismatch",
                "feeds-unknown",
                "feed-count-not-one",
                "duplicate-feed-occurrence",
                "task-targets-unknown",
                "target-basis-unavailable",
                "target-count-not-one",
                "duplicate-target-occurrence",
                "multiple-works",
                "multiple-seasons",
                "draft-binding-unknown",
                "single-season-unconfirmed",
                "episode-range-out-of-scope",
            ],
            {
                taskRowCount: 3,
                draftRowCount: 3,
                feedOccurrenceCount: 6,
                targetOccurrenceCount: 7,
            },
        );
        input.taskRows?.reverse();
        input.draftRows?.reverse();
        for (const row of input.taskRows ?? []) {
            row.feedFingerprints?.reverse();
            row.targets?.reverse();
        }
        expect(evaluateRssLifecycleMapping(JSON.stringify(reverseKeys(input)))).toEqual(result);
    });

    it("does not echo synthetic private text or schema issues from invalid material", () => {
        const input = fixture();
        put(input, "taskRows.0.feedFingerprints.0", syntheticPrivateText);
        const result = evaluateRssLifecycleMapping(JSON.stringify(input));
        expect(result).toEqual(invalidResult);
        expect(JSON.stringify(result)).not.toContain(syntheticPrivateText);
    });
});
