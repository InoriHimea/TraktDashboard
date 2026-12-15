import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JellyfinConfig } from "../services/jellyfin.js";

const { jellyfinFetchMock } = vi.hoisted(() => ({ jellyfinFetchMock: vi.fn() }));
vi.mock("../services/jellyfin.js", () => ({ jellyfinFetch: jellyfinFetchMock }));

import {
    fetchJellyfinDeletionEpisodes,
    fetchJellyfinDeletionMovie,
    verifyJellyfinDeletionLeaf,
    type DeletionLeaf,
} from "../services/jellyfin-delete-snapshot.js";

type Item = Record<string, unknown>;
interface PlannedGet {
    path: string;
    body?: unknown;
    status?: number;
    error?: Error;
    response?: Response;
}

const cfg: JellyfinConfig = {
    url: "https://jellyfin.example.invalid",
    apiKey: "fixture-token-not-a-real-key",
};
const PREFIX = "Jellyfin deletion snapshot rejected: ";
const FIELDS = "ProviderIds,ParentId,Path,DateCreated,MediaSources";
let pending: PlannedGet[];
let unexpected: string[];
let blockedFetch: ReturnType<typeof vi.fn>;

function requestKey(path: string): string {
    const url = new URL(path, "https://test.example.invalid");
    url.searchParams.sort();
    const query = url.searchParams.toString();
    return `${url.pathname}${query ? `?${query}` : ""}`;
}

beforeEach(() => {
    pending = [];
    unexpected = [];
    jellyfinFetchMock.mockReset();
    // 即使 mock 装配错误也不允许任何真实网络调用。
    blockedFetch = vi.fn(() => {
        unexpected.push("global fetch");
        return Promise.reject(new Error("Real fetch is forbidden in this test"));
    });
    vi.stubGlobal("fetch", blockedFetch);
    jellyfinFetchMock.mockImplementation(
        async (actualCfg: JellyfinConfig, path: string, init?: RequestInit) => {
            const next = pending.shift();
            if (
                !next ||
                actualCfg !== cfg ||
                init?.method !== "GET" ||
                init.body !== undefined ||
                requestKey(path) !== requestKey(next.path)
            ) {
                unexpected.push(`${init?.method ?? "unspecified"} ${path}`);
                throw new Error("Unplanned Jellyfin request");
            }
            if (next.error) throw next.error;
            return (
                next.response ??
                new Response(JSON.stringify(next.body), { status: next.status ?? 200 })
            );
        },
    );
});

afterEach(() => {
    try {
        // 请求异常会被产品代码脱敏；另行断言，防止错误路由被拒绝用例掩盖。
        expect(unexpected).toEqual([]);
        expect(pending).toHaveLength(0);
        expect(blockedFetch).not.toHaveBeenCalled();
    } finally {
        vi.unstubAllGlobals();
    }
});

function plan(...requests: PlannedGet[]): void {
    pending.push(...requests);
}

function page(items: Item[], total = items.length, start = 0): Item {
    return { Items: items, TotalRecordCount: total, StartIndex: start };
}

function libraryGet(
    type: "Series" | "Movie",
    body: unknown,
    library = "lib-1",
    start = 0,
): PlannedGet {
    const params = new URLSearchParams({
        ParentId: library,
        IncludeItemTypes: type,
        Recursive: "true",
        Fields: FIELDS,
        EnableTotalRecordCount: "true",
        StartIndex: String(start),
        Limit: "200",
    });
    return { path: `/Items?${params}`, body };
}

function episodesGet(
    body: unknown,
    _selectedSeason: number | null = 1,
    start = 0,
    seriesId = "series-1",
): PlannedGet {
    const params = new URLSearchParams({
        Fields: FIELDS,
        EnableTotalRecordCount: "true",
        StartIndex: String(start),
        Limit: "200",
    });
    // Every selection enumerates the full series to detect shared files across seasons.
    return { path: `/Shows/${encodeURIComponent(seriesId)}/Episodes?${params}`, body };
}

function leafGet(id: string, body: unknown): PlannedGet {
    return { path: `/Items/${encodeURIComponent(id)}`, body };
}

function series(overrides: Item = {}): Item {
    return {
        Id: "series-1",
        Type: "Series",
        IsFolder: true,
        ProviderIds: { Tmdb: "100" },
        ...overrides,
    };
}

function mediaSource(number = 1, overrides: Item = {}): Item {
    return {
        Id: `source-${number}`,
        Path: `/media/show/S01E${String(number).padStart(2, "0")}.mkv`,
        Protocol: "File",
        Container: "mkv",
        Size: 123_456,
        ETag: `etag-${number}`,
        RunTimeTicks: 12_000_000_000,
        MediaStreams: [{ Index: 0, Type: "Video", Codec: "h264", Width: 1920, Height: 1080 }],
        ...overrides,
    };
}

function episode(number = 1, overrides: Item = {}): Item {
    return {
        Id: `episode-${number}`,
        Type: "Episode",
        IsFolder: false,
        ProviderIds: { Tmdb: String(5000 + number) },
        ParentId: "season-1",
        SeriesId: "series-1",
        ParentIndexNumber: 1,
        IndexNumber: number,
        Path: `/media/show/S01E${String(number).padStart(2, "0")}.mkv`,
        DateCreated: "2026-10-01T00:00:00.000Z",
        MediaSources: [mediaSource(number)],
        ...overrides,
    };
}

function movie(overrides: Item = {}): Item {
    return {
        Id: "movie-1",
        Type: "Movie",
        IsFolder: false,
        ProviderIds: { Tmdb: "100" },
        ParentId: "lib-1",
        Path: "/media/movies/movie.mkv",
        DateCreated: "2026-10-01T00:00:00.000Z",
        MediaSources: [mediaSource(1, { Id: "movie-source", Path: "/media/movies/movie.mkv" })],
        ...overrides,
    };
}

function planInventory(items: Item[], season: number | null = 1): void {
    plan(libraryGet("Series", page([series()])), episodesGet(page(items), season));
}

async function episodeLeaf(item = episode()): Promise<DeletionLeaf> {
    planInventory([item]);
    const [leaf] = (await fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1)).episodes;
    if (!leaf) throw new Error("Missing fixture leaf");
    return leaf;
}

function otherSeries(): Item[] {
    return Array.from({ length: 200 }, (_, index) =>
        series({
            Id: `other-series-${index}`,
            ProviderIds: { Tmdb: String(10_000 + index) },
        }),
    );
}

async function rejected(operation: Promise<unknown>, reason?: string): Promise<void> {
    await expect(operation).rejects.toThrow(reason === undefined ? PREFIX : `${PREFIX}${reason}`);
}

describe("严格逐库解析与完整分页", () => {
    it("遍历每个授权 ParentId 的全部 Series 页，再完整分页读取并逐叶核验", async () => {
        const roots = otherSeries();
        const episodes = Array.from({ length: 201 }, (_, index) => episode(index + 1));
        plan(
            libraryGet("Series", page(roots, 201)),
            libraryGet("Series", page([series()], 201, 200), "lib-1", 200),
            libraryGet("Series", page([]), "lib-2"),
            episodesGet(page(episodes.slice(0, 200), 201)),
            episodesGet(page(episodes.slice(200), 201, 200), 1, 200),
        );
        const result = await fetchJellyfinDeletionEpisodes(cfg, ["lib-1", "lib-2"], 100, 1);
        expect(result.seriesId).toBe("series-1");
        expect(result.episodes).toHaveLength(201);
        expect(jellyfinFetchMock).toHaveBeenCalledTimes(5);
        for (const leaf of result.episodes) {
            expect(leaf).toEqual({
                id: `episode-${leaf.episodeNumber}`,
                tmdbId: 5000 + (leaf.episodeNumber ?? 0),
                type: "Episode",
                seriesId: "series-1",
                seasonNumber: 1,
                episodeNumber: leaf.episodeNumber,
                fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
            });
            const original = episodes.find((item) => item.Id === leaf.id);
            plan(leafGet(leaf.id, original));
            await expect(verifyJellyfinDeletionLeaf(cfg, leaf)).resolves.toBeUndefined();
        }
        expect(jellyfinFetchMock).toHaveBeenCalledTimes(206);
    });

    it("整剧不设置 Season，保留特别篇和不同季的所有叶子而非容器", async () => {
        const items = [0, 1, 2].map((season, index) => {
            const path = `/media/show/S0${season}E01.mkv`;
            return episode(index + 1, {
                ParentId: `season-${season}`,
                ParentIndexNumber: season,
                IndexNumber: 1,
                Path: path,
                MediaSources: [mediaSource(index + 1, { Path: path })],
            });
        });
        planInventory(items, null);
        const result = await fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, null);
        expect(
            result.episodes.map((leaf) => [leaf.type, leaf.seasonNumber, leaf.episodeNumber]),
        ).toEqual([
            ["Episode", 0, 1],
            ["Episode", 1, 1],
            ["Episode", 2, 1],
        ]);
    });

    it("单季选择先核整个剧的文件归属，再仅返回所选季", async () => {
        const outside = episode(2, {
            ParentId: "season-2",
            ParentIndexNumber: 2,
            IndexNumber: 1,
            Path: "/media/show/S02E01.mkv",
            MediaSources: [mediaSource(2, { Path: "/media/show/S02E01.mkv" })],
        });
        planInventory([episode(), outside]);
        const result = await fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1);
        expect(result.episodes.map((leaf) => leaf.id)).toEqual(["episode-1"]);
    });

    it("与未选季共享物理路径时拒绝，不能先过滤掉冲突条目", async () => {
        const shared = "/media/show/S01E01.mkv";
        const outside = episode(2, {
            ParentId: "season-2",
            ParentIndexNumber: 2,
            IndexNumber: 1,
            Path: shared,
            MediaSources: [mediaSource(2, { Path: shared })],
        });
        planInventory([episode(), outside]);
        await rejected(
            fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1),
            "shared_episode_file",
        );
    });

    it("已经找到目标也不能跳过失败的后续库", async () => {
        plan(libraryGet("Series", page([series()])), {
            ...libraryGet("Series", {}, "lib-2"),
            status: 503,
        });
        await rejected(
            fetchJellyfinDeletionEpisodes(cfg, ["lib-1", "lib-2"], 100, 1),
            "request_failed",
        );
    });

    it("库中没有唯一目标时抛错，不返回空默认值", async () => {
        plan(libraryGet("Series", page([series({ ProviderIds: { Tmdb: "999" } })])));
        await rejected(fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1), "item_not_found");
    });

    const badInputs: Array<[string, string[], number, number | null]> = [
        ["空授权库", [], 100, 1],
        ["重复授权库", ["lib-1", "lib-1"], 100, 1],
        ["空库 ID", [""], 100, 1],
        ["空白库 ID", [" lib-1 "], 100, 1],
        ["路径分隔符库 ID", ["lib/1"], 100, 1],
        ["查询分隔符库 ID", ["lib?1"], 100, 1],
        ["片段分隔符库 ID", ["lib#1"], 100, 1],
        ["编码分隔符库 ID", ["lib%2F1"], 100, 1],
        ["超长库 ID", ["x".repeat(129)], 100, 1],
        ["过多授权库", Array.from({ length: 101 }, (_, n) => `lib-${n}`), 100, 1],
        ["零 TMDB", ["lib-1"], 0, 1],
        ["非整数 TMDB", ["lib-1"], 1.5, 1],
        ["非安全整数 TMDB", ["lib-1"], Number.MAX_SAFE_INTEGER + 1, 1],
        ["未知季号", ["lib-1"], 100, undefined as unknown as number],
        ["负季号", ["lib-1"], 100, -1],
        ["非整数季号", ["lib-1"], 100, 1.5],
    ];
    it.each(badInputs)("在请求前拒绝%s", async (_label, libraries, tmdbId, season) => {
        await rejected(fetchJellyfinDeletionEpisodes(cfg, libraries, tmdbId, season));
        expect(jellyfinFetchMock).not.toHaveBeenCalled();
    });

    const malformedPages: Array<[string, unknown]> = [
        ["缺少 TotalRecordCount", { Items: [series()], StartIndex: 0 }],
        ["缺少 StartIndex", { Items: [series()], TotalRecordCount: 1 }],
        ["缺少 Items", { TotalRecordCount: 0, StartIndex: 0 }],
        ["Items 为 null", { Items: null, TotalRecordCount: 0, StartIndex: 0 }],
        ["Items 不是数组", { Items: {}, TotalRecordCount: 0, StartIndex: 0 }],
        ["总数为字符串", { Items: [], TotalRecordCount: "0", StartIndex: 0 }],
        ["负总数", page([], -1)],
        ["非整数总数", page([], 0.5)],
        ["总数超过安全上限", page([], 20_001)],
        ["非整数起点", { Items: [], TotalRecordCount: 0, StartIndex: 0.5 }],
        ["错误起点", page([series()], 1, 1)],
        ["总数未到但提前短页", page([series()], 201)],
        ["声明为空但含条目", page([series()], 0)],
        ["末页超出总数", page([series(), series({ Id: "series-2" })], 1)],
        ["无效对象", null],
        ["错误条目类型", page([series({ Type: "Movie" })])],
        ["Series 伪装成叶子", page([series({ IsFolder: false })])],
        ["缺少条目 ID", page([series({ Id: undefined })])],
        ["非字符串 ID", page([series({ Id: 42 })])],
        ["空 ID", page([series({ Id: "" })])],
        ["点路径 ID", page([series({ Id: ".." })])],
        ["路径分隔符 ID", page([series({ Id: "series/1" })])],
        ["查询分隔符 ID", page([series({ Id: "series?1" })])],
        ["反斜线 ID", page([series({ Id: "series\\1" })])],
        ["超长 ID", page([series({ Id: "x".repeat(129) })])],
        ["不可编码 ID", page([series({ Id: "\ud800" })])],
        ["页内重复 ID", page([series(), series()])],
    ];
    it.each(malformedPages)("拒绝 Series 页异常：%s", async (_label, body) => {
        plan(libraryGet("Series", body));
        await rejected(fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1));
    });

    const secondPageFailures: Array<[string, unknown]> = [
        ["总数增加", page([series()], 202, 200)],
        ["总数减少", page([], 200, 200)],
        ["起点回退", page([series()], 201, 0)],
        ["缺少总数", { Items: [series()], StartIndex: 200 }],
        ["缺少起点", { Items: [series()], TotalRecordCount: 201 }],
        ["提前空页", page([], 201, 200)],
        ["末页过长", page([series(), series({ Id: "extra" })], 201, 200)],
        ["跨页重复 ID", page([series({ Id: "other-series-0" })], 201, 200)],
        ["跨页同 TMDB 不同 ID", page([series({ ProviderIds: { Tmdb: "10000" } })], 201, 200)],
    ];
    it.each(secondPageFailures)("拒绝后续 Series 页异常：%s", async (_label, body) => {
        plan(
            libraryGet("Series", page(otherSeries(), 201)),
            libraryGet("Series", body, "lib-1", 200),
        );
        await rejected(fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1));
    });

    it.each(["same-tmdb", "same-item"])("跨库映射不取首项：%s", async (variant) => {
        plan(
            libraryGet("Series", page([series()])),
            libraryGet(
                "Series",
                page([series({ Id: variant === "same-item" ? "series-1" : "series-2" })]),
                "lib-2",
            ),
        );
        await rejected(fetchJellyfinDeletionEpisodes(cfg, ["lib-1", "lib-2"], 100, 1));
    });

    it("即使歧义不是请求的 TMDB，也不接受有歧义的完整映射", async () => {
        plan(
            libraryGet(
                "Series",
                page([
                    series(),
                    series({ Id: "other-a", ProviderIds: { Tmdb: "999" } }),
                    series({ Id: "other-b", ProviderIds: { Tmdb: "999" } }),
                ]),
            ),
        );
        await rejected(
            fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1),
            "ambiguous_tmdb_mapping",
        );
    });

    it.each([undefined, {}, { Tmdb: "invalid" }, { Tmdb: "0100" }, { Tmdb: 100 }])(
        "不静默跳过无法映射的 Series：%j",
        async (providers) => {
            plan(
                libraryGet(
                    "Series",
                    page([series(), series({ Id: "unmapped", ProviderIds: providers })]),
                ),
            );
            await rejected(fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1));
        },
    );
});

describe("Episode 叶子必须完整、唯一、可映射", () => {
    const malformedEpisodes: Array<[string, Item]> = [
        ["缺少 ID", { Id: undefined }],
        ["错误类型", { Type: "Movie" }],
        ["folder 假冒", { IsFolder: true }],
        ["folder 状态不明", { IsFolder: undefined }],
        ["其他剧的集", { SeriesId: "other-series" }],
        ["缺少剧 ID", { SeriesId: undefined }],
        ["缺少父级 ID", { ParentId: undefined }],
        ["不安全叶子 ID", { Id: "episode/1?delete=true" }],
        ["不安全剧 ID", { SeriesId: "series/1" }],
        ["不安全父级 ID", { ParentId: "season/1?delete=true" }],
        ["不安全媒体源 ID", { MediaSources: [mediaSource(1, { Id: "source/1" })] }],
        ["缺少季号", { ParentIndexNumber: undefined }],
        ["季号为 null", { ParentIndexNumber: null }],
        ["负季号", { ParentIndexNumber: -1 }],
        ["非整数季号", { ParentIndexNumber: 1.5 }],
        ["未返回所选季", { ParentIndexNumber: 2 }],
        ["缺少集号", { IndexNumber: undefined }],
        ["零集号", { IndexNumber: 0 }],
        ["负集号", { IndexNumber: -1 }],
        ["非整数集号", { IndexNumber: 1.5 }],
        ["缺少 ProviderIds", { ProviderIds: undefined }],
        ["缺少 TMDB episode ID", { ProviderIds: {} }],
        ["零 TMDB episode ID", { ProviderIds: { Tmdb: "0" } }],
        ["非整数 TMDB episode ID", { ProviderIds: { Tmdb: "1.5" } }],
        ["数字类型 ProviderId", { ProviderIds: { Tmdb: 5001 } }],
        ["不安全 TMDB episode ID", { ProviderIds: { Tmdb: "9007199254740993" } }],
        ["缺少路径", { Path: undefined }],
        ["空白路径", { Path: " " }],
        ["缺少创建时间", { DateCreated: undefined }],
        ["空创建时间", { DateCreated: "" }],
        ["不可解析创建时间", { DateCreated: "not-a-date" }],
        ["多集范围", { IndexNumberEnd: 2 }],
        ["保守拒绝显式结束集号", { IndexNumberEnd: 1 }],
        ["未知媒体源", { MediaSources: null }],
        ["媒体源非数组", { MediaSources: {} }],
        ["缺少媒体源 ID", { MediaSources: [{ Path: "/media/episode.mkv" }] }],
        ["缺少媒体源路径", { MediaSources: [{ Id: "source" }] }],
        ["重复媒体源", { MediaSources: [mediaSource(), mediaSource()] }],
        ["错误流结构", { MediaSources: [mediaSource(1, { MediaStreams: {} })] }],
        ["错误稳定元数据结构", { MediaSources: [mediaSource(1, { Size: {} })] }],
    ];
    it.each(malformedEpisodes)("整体拒绝叶子异常：%s", async (_label, overrides) => {
        planInventory([episode(1, overrides)]);
        await rejected(fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1));
    });

    const badEpisodePages: Array<[string, unknown]> = [
        ["缺少总数", { Items: [episode()], StartIndex: 0 }],
        ["缺少起点", { Items: [episode()], TotalRecordCount: 1 }],
        ["缺少 Items", { TotalRecordCount: 0, StartIndex: 0 }],
        ["显式空集合", page([])],
        ["提前短页", page([episode()], 201)],
        ["多返回条目", page([episode(), episode(2)], 1)],
        ["页内 ID 重复", page([episode(), episode()])],
    ];
    it.each(badEpisodePages)("拒绝 Episodes 页异常：%s", async (_label, body) => {
        plan(libraryGet("Series", page([series()])), episodesGet(body));
        await rejected(fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1));
    });

    const badEpisodeLastPages: Array<[string, unknown]> = [
        ["总数变化", page([episode(201)], 202, 200)],
        ["起点重复", page([episode(201)], 201, 0)],
        ["缺少总数", { Items: [episode(201)], StartIndex: 200 }],
        ["空末页", page([], 201, 200)],
        ["末页越界", page([episode(201), episode(202)], 201, 200)],
        ["跨页 ID 重复", page([episode(1)], 201, 200)],
    ];
    it.each(badEpisodeLastPages)("拒绝后续 Episodes 页异常：%s", async (_label, body) => {
        plan(
            libraryGet("Series", page([series()])),
            episodesGet(
                page(
                    Array.from({ length: 200 }, (_, index) => episode(index + 1)),
                    201,
                ),
            ),
            episodesGet(body, 1, 200),
        );
        await rejected(fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1));
    });

    it("专用 Episodes 请求失败时不返回部分叶子", async () => {
        plan(libraryGet("Series", page([series()])), { ...episodesGet({}), status: 500 });
        await rejected(fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1), "request_failed");
    });

    it("已完整读取的条目中混入无法映射的集时不丢弃它", async () => {
        planInventory([episode(), episode(2, { ProviderIds: {} })]);
        await rejected(fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1));
    });

    const ambiguousEpisodes: Array<[string, Item, string]> = [
        ["相同季集坐标", episode(2, { IndexNumber: 1 }), "duplicate_episode_coordinate"],
        [
            "相同 TMDB episode ID",
            episode(2, { ProviderIds: { Tmdb: "5001" } }),
            "ambiguous_episode_tmdb",
        ],
        ["相同主文件", episode(2, { Path: "/media/show/S01E01.mkv" }), "shared_episode_file"],
        [
            "相同媒体源文件",
            episode(2, {
                MediaSources: [mediaSource(2, { Path: "/media/show/S01E01.mkv" })],
            }),
            "shared_episode_file",
        ],
    ];
    it.each(ambiguousEpisodes)("拒绝多叶歧义：%s", async (_label, other, reason) => {
        planInventory([episode(), other]);
        await rejected(fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1), reason);
    });

    it.each([
        "Show.S01E01E02.mkv",
        "Show.S01E01-E02.mkv",
        "Show.S01E01-02.mkv",
        "Show.1x01-02.mkv",
        "Show.E01-E02.mkv",
    ])("拒绝多集文件名：%s", async (name) => {
        planInventory([episode(1, { Path: `/media/${name}` })]);
        await rejected(fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1), "multi_episode_file");
    });

    it("媒体源暴露多集文件时同样拒绝", async () => {
        planInventory([
            episode(1, { MediaSources: [mediaSource(1, { Path: "/media/S01E01E02.mkv" })] }),
        ]);
        await rejected(fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1), "multi_episode_file");
    });

    it("每次重新枚举包含新增集，旧叶核验不代替集合比较", async () => {
        planInventory([episode()]);
        const before = await fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1);
        planInventory([episode(), episode(2)]);
        const after = await fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1);
        expect(before.episodes.map((leaf) => leaf.id)).toEqual(["episode-1"]);
        expect(after.episodes.map((leaf) => leaf.id)).toEqual(["episode-1", "episode-2"]);
        expect(after.episodes[0]).toEqual(before.episodes[0]);
        const [oldLeaf] = before.episodes;
        if (!oldLeaf) throw new Error("Missing fixture leaf");
        plan(leafGet(oldLeaf.id, episode()));
        await expect(verifyJellyfinDeletionLeaf(cfg, oldLeaf)).resolves.toBeUndefined();
    });

    it("相同总数的新集合也不复用上次快照", async () => {
        planInventory([episode()]);
        const before = await fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1);
        planInventory([episode(2)]);
        const after = await fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1);
        expect(before.episodes).not.toEqual(after.episodes);
        expect(after.episodes.map((leaf) => leaf.id)).toEqual(["episode-2"]);
    });
});

describe("单叶重读、稳定指纹和受控失败", () => {
    const changedItems: Array<[string, Item]> = [
        ["ID", { Id: "other-item" }],
        ["类型", { Type: "Movie" }],
        ["folder", { IsFolder: true }],
        ["TMDB episode ID", { ProviderIds: { Tmdb: "99999" } }],
        ["SeriesId", { SeriesId: "other-series" }],
        ["季号", { ParentIndexNumber: 2 }],
        ["集号", { IndexNumber: 2 }],
        ["ParentId", { ParentId: "different-parent" }],
        ["文件路径", { Path: "/media/replaced.mkv" }],
        ["创建时间", { DateCreated: "2026-10-02T00:00:00.000Z" }],
        ["多集范围", { IndexNumberEnd: 2 }],
        ["媒体源 ID", { MediaSources: [mediaSource(1, { Id: "replaced-source" })] }],
        ["媒体源路径", { MediaSources: [mediaSource(1, { Path: "/media/replaced-source.mkv" })] }],
        ["媒体源大小", { MediaSources: [mediaSource(1, { Size: 654_321 })] }],
        ["媒体源 ETag", { MediaSources: [mediaSource(1, { ETag: "new-etag" })] }],
        [
            "媒体流编码",
            {
                MediaSources: [
                    mediaSource(1, {
                        MediaStreams: [
                            { Index: 0, Type: "Video", Codec: "hevc", Width: 1920, Height: 1080 },
                        ],
                    }),
                ],
            },
        ],
        ["媒体源消失", { MediaSources: undefined }],
    ];
    it.each(changedItems)("原 ID 的%s变化时拒绝", async (_label, changes) => {
        const original = episode();
        const leaf = await episodeLeaf(original);
        plan(leafGet(leaf.id, { ...original, ...changes }));
        await rejected(verifyJellyfinDeletionLeaf(cfg, leaf));
    });

    it("忽略 UserData 和转码会话信息，并规范化媒体源及流的顺序", async () => {
        const video = { Index: 0, Type: "Video", Codec: "h264", Width: 1920, Height: 1080 };
        const audio = { Index: 1, Type: "Audio", Codec: "aac", Channels: 2 };
        const first = mediaSource(1, {
            MediaStreams: [video, audio],
            TranscodingUrl: "/old-session",
            UserData: { Played: false },
        });
        const alternate = mediaSource(2, { Path: "/media/show/alternate.mkv" });
        const original = episode(1, {
            UserData: { Played: false, PlayCount: 0 },
            MediaSources: [first, alternate],
        });
        const leaf = await episodeLeaf(original);
        plan(
            leafGet(leaf.id, {
                ...original,
                Name: "renamed display title",
                UserData: { Played: true, PlayCount: 4, LastPlayedDate: "2026-10-25T00:00:00Z" },
                MediaSources: [
                    alternate,
                    {
                        ...first,
                        TranscodingUrl: "/new-session",
                        UserData: { Played: true },
                        MediaStreams: [
                            audio,
                            { Height: 1080, Width: 1920, Codec: "h264", Type: "Video", Index: 0 },
                        ],
                    },
                ],
            }),
        );
        await expect(verifyJellyfinDeletionLeaf(cfg, leaf)).resolves.toBeUndefined();
    });

    const optionalSources: Array<[string, unknown]> = [
        ["未提供", undefined],
        ["显式空数组", []],
    ];
    it.each(optionalSources)(
        "MediaSources %s时无法核实底层文件，必须拒绝",
        async (_label, sources) => {
            planInventory([episode(1, { MediaSources: sources })]);
            await rejected(
                fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1),
                "invalid_media_sources",
            );
        },
    );

    it("所有路径 ID 仅接受安全字符，128 字符边界可读取与核验", async () => {
        const seriesId = `Series_-${"s".repeat(120)}`;
        const id = `Episode-${"e".repeat(120)}`;
        const library = `Library-${"l".repeat(120)}`;
        const original = episode(1, {
            Id: id,
            SeriesId: seriesId,
            ParentId: "p".repeat(128),
            MediaSources: [mediaSource(1, { Id: "m".repeat(128) })],
        });
        plan(
            libraryGet("Series", page([series({ Id: seriesId })]), library),
            episodesGet(page([original]), 1, 0, seriesId),
        );
        const [leaf] = (await fetchJellyfinDeletionEpisodes(cfg, [library], 100, 1)).episodes;
        if (!leaf) throw new Error("Missing fixture leaf");
        expect(leaf.id).toHaveLength(128);
        expect(leaf.seriesId).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
        plan(leafGet(id, original));
        await expect(verifyJellyfinDeletionLeaf(cfg, leaf)).resolves.toBeUndefined();
    });

    it("未知 ID 不可核验，响应内敏感内容不会进入受控错误", async () => {
        const leaf = await episodeLeaf();
        plan({
            ...leafGet(leaf.id, { Message: "private path and fixture-token-not-a-real-key" }),
            status: 404,
        });
        await rejected(verifyJellyfinDeletionLeaf(cfg, leaf), "request_failed");
    });

    it.each(["network", "invalid-json"])("%s 异常不暴露原始秘密或 cause", async (mode) => {
        const secret = "https://secret.invalid/private?api_key=DO_NOT_LEAK";
        const request = libraryGet("Series", {});
        plan(
            mode === "network"
                ? { ...request, error: new Error(secret) }
                : { ...request, response: new Response(secret, { status: 200 }) },
        );
        let failure: unknown;
        try {
            await fetchJellyfinDeletionEpisodes(cfg, ["lib-1"], 100, 1);
        } catch (error) {
            failure = error;
        }
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toBe(`${PREFIX}request_failed`);
        expect((failure as Error).cause).toBeUndefined();
        expect(String(failure)).not.toContain("DO_NOT_LEAK");
        expect(String(failure)).not.toContain(cfg.apiKey);
        expect(String(failure)).not.toContain("secret.invalid");
    });

    const invalidLeaves: Array<[string, Item]> = [
        ["空 ID", { id: "" }],
        ["路径分隔符 ID", { id: "episode/1" }],
        ["查询分隔符 ID", { id: "episode?1" }],
        ["片段分隔符 ID", { id: "episode#1" }],
        ["编码路径分隔符 ID", { id: "episode%2F1" }],
        ["不安全 SeriesId", { seriesId: "series/1" }],
        ["超长 ID", { id: "x".repeat(129) }],
        ["容器类型", { type: "Series" }],
        ["非法 TMDB", { tmdbId: 0 }],
        ["缺失 seriesId", { seriesId: null }],
        ["缺失季号", { seasonNumber: null }],
        ["缺失集号", { episodeNumber: null }],
        ["错误指纹", { fingerprint: "not-sha256" }],
        ["Movie 附带集身份", { type: "Movie" }],
    ];
    it.each(invalidLeaves)("在发请求前拒绝非法 leaf：%s", async (_label, overrides) => {
        const leaf = {
            id: "episode-1",
            tmdbId: 5001,
            type: "Episode",
            seriesId: "series-1",
            seasonNumber: 1,
            episodeNumber: 1,
            fingerprint: "a".repeat(64),
            ...overrides,
        } as DeletionLeaf;
        await rejected(verifyJellyfinDeletionLeaf(cfg, leaf));
        expect(jellyfinFetchMock).not.toHaveBeenCalled();
    });

    it("结构正确但不匹配的指纹也必须拒绝", async () => {
        const original = episode();
        const leaf = await episodeLeaf(original);
        plan(leafGet(leaf.id, original));
        const fingerprint = leaf.fingerprint === "a".repeat(64) ? "b".repeat(64) : "a".repeat(64);
        await rejected(verifyJellyfinDeletionLeaf(cfg, { ...leaf, fingerprint }), "leaf_changed");
    });
});

describe("Movie 严格叶子合同", () => {
    it("完整枚举所有授权库，只返回唯一 Movie 叶子并支持单叶 GET 核验", async () => {
        const original = movie();
        plan(libraryGet("Movie", page([])), libraryGet("Movie", page([original]), "lib-2"));
        const leaf = await fetchJellyfinDeletionMovie(cfg, ["lib-1", "lib-2"], 100);
        expect(leaf).toEqual({
            id: "movie-1",
            tmdbId: 100,
            type: "Movie",
            seriesId: null,
            seasonNumber: null,
            episodeNumber: null,
            fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
        plan(leafGet(leaf.id, original));
        await expect(verifyJellyfinDeletionLeaf(cfg, leaf)).resolves.toBeUndefined();
    });

    it("Movie 后续库失败也不能返回已找到的电影", async () => {
        plan(libraryGet("Movie", page([movie()])), {
            ...libraryGet("Movie", {}, "lib-2"),
            status: 500,
        });
        await rejected(fetchJellyfinDeletionMovie(cfg, ["lib-1", "lib-2"], 100), "request_failed");
    });

    it("跨库同 TMDB 不同 Movie ID 不能取首项", async () => {
        plan(
            libraryGet("Movie", page([movie()])),
            libraryGet("Movie", page([movie({ Id: "movie-2" })]), "lib-2"),
        );
        await rejected(
            fetchJellyfinDeletionMovie(cfg, ["lib-1", "lib-2"], 100),
            "ambiguous_tmdb_mapping",
        );
    });

    it("缺少电影分页总数不能返回电影", async () => {
        plan(libraryGet("Movie", { Items: [movie()], StartIndex: 0 }));
        await rejected(fetchJellyfinDeletionMovie(cfg, ["lib-1"], 100));
    });

    it("电影同样读取后续页，不能在第一页截断", async () => {
        const others = Array.from({ length: 200 }, (_, index) =>
            movie({
                Id: `other-movie-${index}`,
                ProviderIds: { Tmdb: String(10_000 + index) },
            }),
        );
        plan(
            libraryGet("Movie", page(others, 201)),
            libraryGet("Movie", page([movie()], 201, 200), "lib-1", 200),
        );
        expect(await fetchJellyfinDeletionMovie(cfg, ["lib-1"], 100)).toMatchObject({
            id: "movie-1",
            tmdbId: 100,
        });
    });

    const badMovies: Array<[string, Item]> = [
        ["folder 假冒", { IsFolder: true }],
        ["folder 状态缺失", { IsFolder: undefined }],
        ["错误类型", { Type: "Episode" }],
        ["缺少 ID", { Id: undefined }],
        ["缺少 TMDB", { ProviderIds: {} }],
        ["TMDB 不匹配", { ProviderIds: { Tmdb: "999" } }],
        ["缺少 ParentId", { ParentId: undefined }],
        ["不安全 Movie ID", { Id: "movie/1?delete=true" }],
        ["不安全 ParentId", { ParentId: "library/1" }],
        ["空 Path", { Path: "" }],
        ["缺少 DateCreated", { DateCreated: undefined }],
        ["含 SeriesId", { SeriesId: "series-1" }],
        ["含季号", { ParentIndexNumber: 1 }],
        ["含集号", { IndexNumber: 1 }],
        ["含结束集号", { IndexNumberEnd: 2 }],
    ];
    it.each(badMovies)("拒绝不明确的 Movie：%s", async (_label, changes) => {
        plan(libraryGet("Movie", page([movie(changes)])));
        await rejected(fetchJellyfinDeletionMovie(cfg, ["lib-1"], 100));
    });

    it.each([
        { IsFolder: true },
        { ProviderIds: { Tmdb: "101" } },
        { Path: "/media/replacement.mkv" },
        { ParentId: "other-library" },
    ])("Movie 核验也拒绝已变更项目：%j", async (changes) => {
        const original = movie();
        plan(libraryGet("Movie", page([original])));
        const leaf = await fetchJellyfinDeletionMovie(cfg, ["lib-1"], 100);
        plan(leafGet(leaf.id, { ...original, ...changes }));
        await rejected(verifyJellyfinDeletionLeaf(cfg, leaf));
    });

    it("空授权库不会退化成全服务器 Movie 查询", async () => {
        await rejected(fetchJellyfinDeletionMovie(cfg, [], 100), "invalid_libraries");
        expect(jellyfinFetchMock).not.toHaveBeenCalled();
    });
});
