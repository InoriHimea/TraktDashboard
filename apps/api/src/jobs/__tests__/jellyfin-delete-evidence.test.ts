import { describe, expect, it } from "vitest";
import { SEASON_DELETE_BUFFER_DAYS } from "../jellyfin-auto-delete-rules.js";
import {
    DeleteSafetyError,
    planShowLeafDeletion,
    type LocalDeletionEpisode,
} from "../jellyfin-delete-evidence.js";

type PlanInput = Parameters<typeof planShowLeafDeletion>[0];
type Leaf = PlanInput["inventory"]["episodes"][number];

interface MetadataEpisode {
    id: number;
    season_number: number;
    episode_number: number;
    air_date: string | null;
    show_id?: number;
}

interface SeasonDetail {
    season_number: number;
    episodes: MetadataEpisode[];
    episode_count?: number;
    show_id?: number;
}

interface Fixture extends Omit<PlanInput, "show" | "seasons"> {
    show: {
        id: number;
        status: string;
        number_of_episodes: number;
        number_of_seasons: number;
        seasons: { season_number: number; episode_count: number }[];
    };
    seasons: SeasonDetail[];
}

const NOW_MS = Date.UTC(2026, 9, 25);

function metadata(id: number, seasonNumber: number, episodeNumber: number): MetadataEpisode {
    return {
        id,
        season_number: seasonNumber,
        episode_number: episodeNumber,
        air_date: "2026-10-17",
    };
}

function local(episode: MetadataEpisode): LocalDeletionEpisode {
    return {
        tmdbId: episode.id,
        seasonNumber: episode.season_number,
        episodeNumber: episode.episode_number,
        watched: true,
    };
}

function leaf(episode: MetadataEpisode): Leaf {
    return {
        id: `leaf-${episode.id}`,
        tmdbId: episode.id,
        type: "Episode",
        seriesId: "series-42",
        seasonNumber: episode.season_number,
        episodeNumber: episode.episode_number,
        fingerprint: `fingerprint-${episode.id}`,
    };
}

function fixture(seasonNumber: number | null = 1): Fixture {
    const first = { season_number: 1, episodes: [metadata(101, 1, 1), metadata(102, 1, 2)] };
    const second = { season_number: 2, episodes: [metadata(201, 2, 1)] };
    const all = [...first.episodes, ...second.episodes];
    return {
        tmdbId: 42,
        seasonNumber,
        show: {
            id: 42,
            status: "Ended",
            number_of_episodes: 3,
            number_of_seasons: 2,
            seasons: [
                { season_number: 1, episode_count: 2 },
                { season_number: 2, episode_count: 1 },
            ],
        },
        seasons: seasonNumber === null ? [first, second] : [first],
        localEpisodes: all.map(local),
        inventory: {
            seriesId: "series-42",
            episodes: (seasonNumber === null ? all : first.episodes).map(leaf),
        },
        nowMs: NOW_MS,
    };
}

function expectRejected(input: PlanInput, reason: string): void {
    try {
        planShowLeafDeletion(input);
    } catch (error) {
        expect(error).toBeInstanceOf(DeleteSafetyError);
        expect(error).toMatchObject({ name: "DeleteSafetyError", message: reason });
        return;
    }
    throw new Error("Expected DeleteSafetyError");
}

interface FailureCase {
    name: string;
    reason: string;
    scope?: number | null;
    mutate: (input: Fixture) => void;
}

describe("planShowLeafDeletion：无副作用、固定逐集清单", () => {
    it("指定单季允许仍在连载，只返回该季的 Episode", () => {
        const input = fixture();
        input.show.status = "Returning Series";
        input.localEpisodes[2].watched = false;
        input.localEpisodes[2].tmdbId = null;
        expect(planShowLeafDeletion(input)).toEqual(input.inventory.episodes);
    });

    it.each(["Ended", "Canceled"])("整剧接受 TMDB 标准结束状态 %s", (status) => {
        const input = fixture(null);
        input.show.status = status;
        expect(planShowLeafDeletion(input).map((item) => item.id)).toEqual([
            "leaf-101",
            "leaf-102",
            "leaf-201",
        ]);
    });

    it.each([1, null])("范围 %s 可只收藏一部分，但 metadata/local 仍须完整", (scope) => {
        const input = fixture(scope);
        input.inventory.episodes = [input.inventory.episodes[0]];
        expect(planShowLeafDeletion(input)).toEqual([leaf(metadata(101, 1, 1))]);
    });

    it("按稳定 id 与季集号匹配，不依赖四个来源的排列顺序", () => {
        const input = fixture(null);
        input.show.seasons.reverse();
        input.seasons.reverse();
        for (const season of input.seasons) season.episodes.reverse();
        input.localEpisodes.reverse();
        input.inventory.episodes.reverse();
        expect(planShowLeafDeletion(input)).toEqual(fixture(null).inventory.episodes);
    });

    it("不改写输入；后续库存增项或改写不会扩张、篡改已核验清单", () => {
        const input = fixture();
        const original = fixture();
        const planned = planShowLeafDeletion(input);
        expect(input).toEqual(original);
        expect(planned).not.toBe(input.inventory.episodes);
        expect(planned[0]).not.toBe(input.inventory.episodes[0]);
        input.inventory.episodes[0].id = "changed-after-planning";
        input.inventory.episodes[0].fingerprint = "changed-fingerprint";
        input.inventory.episodes.push(leaf(metadata(103, 1, 3)));
        expect(planned).toEqual(original.inventory.episodes);
    });
});

describe("日期与用户保留的 7 天缓冲", () => {
    it("复用既有常量，超过严格边界 1ms 才可删除", () => {
        expect(SEASON_DELETE_BUFFER_DAYS).toBe(7);
        const input = fixture();
        input.seasons[0].episodes[1].air_date = "2026-10-18";
        input.nowMs += 1;
        expect(planShowLeafDeletion(input)).toHaveLength(2);
    });

    it("合法闰日按 UTC 解析", () => {
        const input = fixture();
        input.seasons[0].episodes[0].air_date = "2024-02-29";
        expect(planShowLeafDeletion(input)).toHaveLength(2);
    });

    it.each([
        { date: "2026-10-18", reason: "EPISODE_BUFFER_NOT_ELAPSED" },
        { date: "2026-10-19", reason: "EPISODE_BUFFER_NOT_ELAPSED" },
        { date: "2026-10-26", reason: "EPISODE_BUFFER_NOT_ELAPSED" },
        { date: null, reason: "INVALID_AIR_DATE" },
        { date: "", reason: "INVALID_AIR_DATE" },
        { date: "2026-02-30", reason: "INVALID_AIR_DATE" },
        { date: "2025-02-29", reason: "INVALID_AIR_DATE" },
        { date: "2026-13-01", reason: "INVALID_AIR_DATE" },
        { date: "2026-00-17", reason: "INVALID_AIR_DATE" },
        { date: "2026-10-00", reason: "INVALID_AIR_DATE" },
        { date: "2026-1-17", reason: "INVALID_AIR_DATE" },
        { date: "2026-10-17T00:00:00Z", reason: "INVALID_AIR_DATE" },
        { date: "2026-10-17 private-payload", reason: "INVALID_AIR_DATE" },
        { date: "0000-01-01", reason: "INVALID_AIR_DATE" },
    ])("拒绝日期 $date，仅返回受控 reason", ({ date, reason }) => {
        const input = fixture();
        // 该集不在 Jellyfin 库存中也不能跳过日期核验。
        input.inventory.episodes = [input.inventory.episodes[0]];
        input.seasons[0].episodes[1].air_date = date;
        expectRejected(input, reason);
    });

    it("不足边界 1ms 时拒绝", () => {
        const input = fixture();
        input.seasons[0].episodes[1].air_date = "2026-10-18";
        input.nowMs -= 1;
        expectRejected(input, "EPISODE_BUFFER_NOT_ELAPSED");
    });
});

describe("metadata fail-closed", () => {
    const failures: FailureCase[] = [
        {
            name: "show id 不符",
            reason: "INVALID_SHOW",
            mutate: (x) => {
                x.show.id = 43;
            },
        },
        {
            name: "show id 不作字符串强转",
            reason: "INVALID_SHOW",
            mutate: (x) => {
                x.show.id = "42" as unknown as number;
            },
        },
        {
            name: "选择 id 非正整数",
            reason: "INVALID_SELECTION",
            mutate: (x) => {
                x.tmdbId = 0;
            },
        },
        {
            name: "不直接选择 specials 0",
            reason: "INVALID_SELECTION",
            mutate: (x) => {
                x.seasonNumber = 0;
            },
        },
        {
            name: "选择季编号非整数",
            reason: "INVALID_SELECTION",
            mutate: (x) => {
                x.seasonNumber = 1.5;
            },
        },
        {
            name: "now NaN",
            reason: "INVALID_NOW",
            mutate: (x) => {
                x.nowMs = Number.NaN;
            },
        },
        {
            name: "now Infinity",
            reason: "INVALID_NOW",
            mutate: (x) => {
                x.nowMs = Number.POSITIVE_INFINITY;
            },
        },
        {
            name: "now 超出 Date 范围",
            reason: "INVALID_NOW",
            mutate: (x) => {
                x.nowMs = 8_640_000_000_000_001;
            },
        },
        {
            name: "show 重复季",
            reason: "INVALID_SEASONS",
            mutate: (x) => {
                x.show.seasons.push({ ...x.show.seasons[0] });
            },
        },
        {
            name: "show 季编号为负",
            reason: "INVALID_SEASONS",
            mutate: (x) => {
                x.show.seasons[0].season_number = -1;
            },
        },
        {
            name: "show 季编号非整数",
            reason: "INVALID_SEASONS",
            mutate: (x) => {
                x.show.seasons[0].season_number = 1.5;
            },
        },
        {
            name: "episode_count 为负",
            reason: "INVALID_SEASONS",
            mutate: (x) => {
                x.show.seasons[0].episode_count = -1;
            },
        },
        {
            name: "episode_count 非整数",
            reason: "INVALID_SEASONS",
            mutate: (x) => {
                x.show.seasons[0].episode_count = 2.5;
            },
        },
        {
            name: "episode_count NaN",
            reason: "INVALID_SEASONS",
            mutate: (x) => {
                x.show.seasons[0].episode_count = Number.NaN;
            },
        },
        {
            name: "选定季不存在",
            reason: "SEASON_DETAILS_MISMATCH",
            mutate: (x) => {
                x.seasonNumber = 3;
            },
        },
        {
            name: "选定季为空",
            reason: "SEASON_DETAILS_MISMATCH",
            mutate: (x) => {
                x.show.seasons[0].episode_count = 0;
            },
        },
        {
            name: "缺详情",
            reason: "SEASON_DETAILS_MISMATCH",
            mutate: (x) => {
                x.seasons = [];
            },
        },
        {
            name: "重复详情",
            reason: "SEASON_DETAILS_MISMATCH",
            mutate: (x) => {
                x.seasons.push(x.seasons[0]);
            },
        },
        {
            name: "未知详情",
            reason: "SEASON_DETAILS_MISMATCH",
            mutate: (x) => {
                x.seasons[0].season_number = 3;
            },
        },
        {
            name: "单季不能混入其它季详情",
            reason: "SEASON_DETAILS_MISMATCH",
            mutate: (x) => {
                x.seasons.push(fixture(null).seasons[1]);
            },
        },
        {
            name: "详情季编号非法",
            reason: "SEASON_DETAILS_MISMATCH",
            mutate: (x) => {
                x.seasons[0].season_number = 1.5;
            },
        },
        {
            name: "摘要 count 与清单冲突",
            reason: "SEASON_DETAILS_MISMATCH",
            mutate: (x) => {
                x.show.seasons[0].episode_count = 3;
            },
        },
        {
            name: "详情 count 与摘要冲突",
            reason: "SEASON_DETAILS_MISMATCH",
            mutate: (x) => {
                x.seasons[0].episode_count = 3;
            },
        },
        {
            name: "详情来自其它剧",
            reason: "SEASON_DETAILS_MISMATCH",
            mutate: (x) => {
                x.seasons[0].show_id = 43;
            },
        },
        {
            name: "episode id 非正",
            reason: "INVALID_METADATA_EPISODE",
            mutate: (x) => {
                x.seasons[0].episodes[0].id = 0;
            },
        },
        {
            name: "episode id 不作字符串强转",
            reason: "INVALID_METADATA_EPISODE",
            mutate: (x) => {
                x.seasons[0].episodes[0].id = "101" as unknown as number;
            },
        },
        {
            name: "episode 集编号非正",
            reason: "INVALID_METADATA_EPISODE",
            mutate: (x) => {
                x.seasons[0].episodes[0].episode_number = 0;
            },
        },
        {
            name: "episode 季编号与详情冲突",
            reason: "INVALID_METADATA_EPISODE",
            mutate: (x) => {
                x.seasons[0].episodes[0].season_number = 2;
            },
        },
        {
            name: "episode 来自其它剧",
            reason: "INVALID_METADATA_EPISODE",
            mutate: (x) => {
                x.seasons[0].episodes[0].show_id = 43;
            },
        },
        {
            name: "重复 episode id",
            reason: "DUPLICATE_METADATA_EPISODE",
            mutate: (x) => {
                x.seasons[0].episodes[1].id = 101;
            },
        },
        {
            name: "重复季集号",
            reason: "DUPLICATE_METADATA_EPISODE",
            mutate: (x) => {
                x.seasons[0].episodes[1].episode_number = 1;
            },
        },
        {
            name: "跨季重复 episode id",
            reason: "DUPLICATE_METADATA_EPISODE",
            scope: null,
            mutate: (x) => {
                x.seasons[1].episodes[0].id = 101;
            },
        },
        {
            name: "整剧不能只核本地已知的一季",
            reason: "SEASON_DETAILS_MISMATCH",
            scope: null,
            mutate: (x) => {
                x.seasons.pop();
                x.localEpisodes.pop();
                x.inventory.episodes.pop();
            },
        },
        {
            name: "整剧 number_of_seasons 冲突",
            reason: "SHOW_TOTALS_MISMATCH",
            scope: null,
            mutate: (x) => {
                x.show.number_of_seasons = 3;
            },
        },
        {
            name: "整剧 number_of_episodes 冲突",
            reason: "SHOW_TOTALS_MISMATCH",
            scope: null,
            mutate: (x) => {
                x.show.number_of_episodes = 4;
            },
        },
        {
            name: "整剧缺总集数",
            reason: "SHOW_TOTALS_MISMATCH",
            scope: null,
            mutate: (x) => {
                x.show.number_of_episodes = undefined as unknown as number;
            },
        },
        {
            name: "整剧 zero-count 正季也不能忽略",
            reason: "EMPTY_REGULAR_SEASON",
            scope: null,
            mutate: (x) => {
                x.show.seasons.push({ season_number: 3, episode_count: 0 });
                x.show.number_of_seasons = 3;
            },
        },
    ];
    it.each(failures)("$name", ({ reason, scope, mutate }) => {
        const input = fixture(scope === undefined ? 1 : scope);
        mutate(input);
        expectRejected(input, reason);
    });

    it.each([
        "Returning Series",
        "In Production",
        "Planned",
        "Pilot",
        "Cancelled",
        "ended",
        "",
        null,
    ])("整剧拒绝未满足的状态 %s，即使带 fresh 标记", (status) => {
        const input = fixture(null);
        const show = { ...input.show, status, fresh: true, isFresh: true };
        expectRejected({ ...input, show }, "SHOW_NOT_ENDED");
    });

    it.each([
        { patch: { show: null }, reason: "INVALID_SHOW" },
        { patch: { show: { id: 42 } }, reason: "INVALID_SHOW" },
        { patch: { seasons: null }, reason: "SEASON_DETAILS_MISMATCH" },
        { patch: { seasons: [null] }, reason: "SEASON_DETAILS_MISMATCH" },
        { patch: { seasons: [{ season_number: 1 }] }, reason: "SEASON_DETAILS_MISMATCH" },
        { patch: { localEpisodes: null }, reason: "INVALID_LOCAL_EPISODE" },
        { patch: { localEpisodes: [null] }, reason: "INVALID_LOCAL_EPISODE" },
        { patch: { inventory: null }, reason: "INVALID_INVENTORY" },
        { patch: { inventory: { seriesId: "series-42" } }, reason: "INVALID_INVENTORY" },
        {
            patch: { inventory: { seriesId: "series-42", episodes: [null] } },
            reason: "INVALID_INVENTORY_LEAF",
        },
    ])("错误结构只抛受控 $reason", ({ patch, reason }) => {
        expectRejected({ ...fixture(), ...patch } as unknown as PlanInput, reason);
    });
});

describe("本地观看记录必须逐集一一对应", () => {
    const failures: FailureCase[] = [
        {
            name: "少一集观看记录",
            reason: "LOCAL_EPISODE_MISMATCH",
            mutate: (x) => {
                x.localEpisodes.splice(1, 1);
            },
        },
        {
            name: "未观看",
            reason: "UNWATCHED_EPISODE",
            mutate: (x) => {
                x.localEpisodes[1].watched = false;
            },
        },
        {
            name: "watched 不接受 truthy",
            reason: "UNWATCHED_EPISODE",
            mutate: (x) => {
                x.localEpisodes[1].watched = 1 as unknown as boolean;
            },
        },
        {
            name: "缺稳定 TMDB id",
            reason: "INVALID_LOCAL_EPISODE",
            mutate: (x) => {
                x.localEpisodes[0].tmdbId = null;
            },
        },
        {
            name: "集编号非法",
            reason: "INVALID_LOCAL_EPISODE",
            mutate: (x) => {
                x.localEpisodes[0].episodeNumber = 0;
            },
        },
        {
            name: "相同计数但 id 互换",
            reason: "LOCAL_EPISODE_MISMATCH",
            mutate: (x) => {
                x.localEpisodes[0].tmdbId = 102;
                x.localEpisodes[1].tmdbId = 101;
            },
        },
        {
            name: "本地 id 映射冲突",
            reason: "LOCAL_EPISODE_MISMATCH",
            mutate: (x) => {
                x.localEpisodes[0].episodeNumber = 3;
            },
        },
        {
            name: "其它季不能复用所选集的 id",
            reason: "LOCAL_EPISODE_MISMATCH",
            mutate: (x) => {
                x.localEpisodes[2].tmdbId = 101;
            },
        },
        {
            name: "重复本地 id",
            reason: "DUPLICATE_LOCAL_EPISODE",
            mutate: (x) => {
                x.localEpisodes.push({ ...x.localEpisodes[0] });
            },
        },
        {
            name: "重复本地季集号但 id 不同",
            reason: "DUPLICATE_LOCAL_EPISODE",
            mutate: (x) => {
                x.localEpisodes.push({ ...x.localEpisodes[0], tmdbId: 999 });
            },
        },
        {
            name: "本地未知新集",
            reason: "LOCAL_EPISODE_MISMATCH",
            mutate: (x) => {
                x.localEpisodes.push(local(metadata(103, 1, 3)));
            },
        },
        {
            name: "整剧不能漏掉未收藏集的观看",
            reason: "UNWATCHED_EPISODE",
            scope: null,
            mutate: (x) => {
                x.inventory.episodes.pop();
                x.localEpisodes[2].watched = false;
            },
        },
    ];
    it.each(failures)("$name", ({ reason, scope, mutate }) => {
        const input = fixture(scope === undefined ? 1 : scope);
        mutate(input);
        expectRejected(input, reason);
    });
});

describe("Jellyfin 库存拒绝未知、重复、冲突或非 Episode 条目", () => {
    const failures: FailureCase[] = [
        {
            name: "没有可删 leaf",
            reason: "NO_DELETION_LEAVES",
            mutate: (x) => {
                x.inventory.episodes = [];
            },
        },
        {
            name: "缺 series id",
            reason: "INVALID_INVENTORY",
            mutate: (x) => {
                x.inventory.seriesId = " ";
            },
        },
        {
            name: "未知新集",
            reason: "INVENTORY_EPISODE_MISMATCH",
            mutate: (x) => {
                x.inventory.episodes.push(leaf(metadata(103, 1, 3)));
            },
        },
        {
            name: "不静默滤掉未经本次 metadata 核验的其它季",
            reason: "INVENTORY_EPISODE_MISMATCH",
            mutate: (x) => {
                x.inventory.episodes.push(leaf(metadata(201, 2, 1)));
            },
        },
        {
            name: "缺 item id",
            reason: "INVALID_INVENTORY_LEAF",
            mutate: (x) => {
                x.inventory.episodes[0].id = "";
            },
        },
        {
            name: "缺 TMDB id",
            reason: "INVALID_INVENTORY_LEAF",
            mutate: (x) => {
                x.inventory.episodes[0].tmdbId = null as unknown as number;
            },
        },
        {
            name: "缺 fingerprint",
            reason: "INVALID_INVENTORY_LEAF",
            mutate: (x) => {
                x.inventory.episodes[0].fingerprint = " ";
            },
        },
        {
            name: "series id 冲突",
            reason: "INVALID_INVENTORY_LEAF",
            mutate: (x) => {
                x.inventory.episodes[0].seriesId = "private-other-series";
            },
        },
        {
            name: "季编号缺失",
            reason: "INVALID_INVENTORY_LEAF",
            mutate: (x) => {
                x.inventory.episodes[0].seasonNumber = null;
            },
        },
        {
            name: "集编号缺失",
            reason: "INVALID_INVENTORY_LEAF",
            mutate: (x) => {
                x.inventory.episodes[0].episodeNumber = null;
            },
        },
        {
            name: "TMDB id 与季集号冲突",
            reason: "INVENTORY_EPISODE_MISMATCH",
            mutate: (x) => {
                x.inventory.episodes[0].tmdbId = 999;
            },
        },
        {
            name: "季集号与 TMDB id 冲突",
            reason: "INVENTORY_EPISODE_MISMATCH",
            mutate: (x) => {
                x.inventory.episodes[0].episodeNumber = 2;
            },
        },
        {
            name: "重复 Jellyfin id",
            reason: "DUPLICATE_INVENTORY_LEAF",
            mutate: (x) => {
                x.inventory.episodes[1].id = x.inventory.episodes[0].id;
            },
        },
        {
            name: "不同 Jellyfin id 重复 TMDB id",
            reason: "DUPLICATE_INVENTORY_LEAF",
            mutate: (x) => {
                x.inventory.episodes.push({ ...x.inventory.episodes[0], id: "another-leaf" });
            },
        },
        {
            name: "不同 id 重复季集号",
            reason: "DUPLICATE_INVENTORY_LEAF",
            mutate: (x) => {
                x.inventory.episodes.push({
                    ...x.inventory.episodes[0],
                    id: "another-leaf",
                    tmdbId: 999,
                });
            },
        },
        {
            name: "不允许电影 leaf",
            reason: "INVALID_INVENTORY_LEAF",
            mutate: (x) => {
                x.inventory.episodes[0].type = "Movie";
            },
        },
        {
            name: "不允许季容器",
            reason: "INVALID_INVENTORY_LEAF",
            mutate: (x) => {
                x.inventory.episodes[0].type = "Season" as Leaf["type"];
            },
        },
        {
            name: "不允许剧容器",
            reason: "INVALID_INVENTORY_LEAF",
            mutate: (x) => {
                x.inventory.episodes[0].type = "Series" as Leaf["type"];
            },
        },
        {
            name: "伪装 Episode 的剧容器 id",
            reason: "INVALID_INVENTORY_LEAF",
            mutate: (x) => {
                x.inventory.episodes[0].id = x.inventory.seriesId;
            },
        },
    ];
    it.each(failures)("$name", ({ reason, scope, mutate }) => {
        const input = fixture(scope === undefined ? 1 : scope);
        mutate(input);
        expectRejected(input, reason);
    });
});

describe("整剧 specials 与正季总数", () => {
    it.each([false, true])("空 specials 可忽略，是否附带空详情：%s", (includeDetail) => {
        const input = fixture(null);
        input.show.seasons.unshift({ season_number: 0, episode_count: 0 });
        if (includeDetail)
            input.seasons.unshift({ season_number: 0, episode_count: 0, episodes: [] });
        expect(planShowLeafDeletion(input)).toEqual(fixture(null).inventory.episodes);
    });

    it("非空 specials 与其它非空季一样逐集核验，且不充抵正季总数", () => {
        const input = fixture(null);
        const special = metadata(901, 0, 1);
        input.show.seasons.unshift({ season_number: 0, episode_count: 1 });
        input.seasons.unshift({ season_number: 0, episodes: [special] });
        input.localEpisodes.push(local(special));
        input.inventory.episodes.push(leaf(special));
        expect(planShowLeafDeletion(input).map((item) => item.id)).toEqual([
            "leaf-901",
            "leaf-101",
            "leaf-102",
            "leaf-201",
        ]);
    });

    it.each([false, true])(
        "Jellyfin 未知 special 必须拒绝，show 是否声明空 specials：%s",
        (emptySpecials) => {
            const input = fixture(null);
            if (emptySpecials) input.show.seasons.unshift({ season_number: 0, episode_count: 0 });
            input.inventory.episodes.push(leaf(metadata(901, 0, 1)));
            expectRejected(input, "INVENTORY_EPISODE_MISMATCH");
        },
    );

    it("本地未知 special 也不能静默排除", () => {
        const input = fixture(null);
        input.show.seasons.unshift({ season_number: 0, episode_count: 0 });
        input.localEpisodes.push(local(metadata(901, 0, 1)));
        expectRejected(input, "LOCAL_EPISODE_MISMATCH");
    });

    it("非空 specials 缺详情时拒绝", () => {
        const input = fixture(null);
        input.show.seasons.unshift({ season_number: 0, episode_count: 1 });
        expectRejected(input, "SEASON_DETAILS_MISMATCH");
    });

    it("不能把 specials 算进 number_of_episodes 掩盖计数漂移", () => {
        const input = fixture(null);
        input.show.seasons.unshift({ season_number: 0, episode_count: 1 });
        input.show.number_of_episodes = 4;
        expectRejected(input, "SHOW_TOTALS_MISMATCH");
    });
});
