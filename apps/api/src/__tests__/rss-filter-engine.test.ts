import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import type { RssBinding, RssTemplateConfig } from "@trakt-dashboard/types";
import { compileRssFilter, evaluateRssTitle } from "../services/rss-filter.js";

// NASTool executes `re.search(pattern, text, re.I)` with Python's `re` (app/filter.py,
// check_torrent_filter). The JS emulation used for previews must agree with it.
const config: RssTemplateConfig = {
    parserId: 1,
    filterGroupId: null,
    downloadSettingId: null,
    interval: 30,
    proxy: false,
    savePath: "",
    fansubKeywords: [],
    languageKeywords: [],
    qualityKeywords: [],
    excludeKeywords: [],
    excludeBatch: true,
};
const bind = (season: number, over: Partial<RssBinding> = {}): RssBinding => ({
    tmdbId: 7,
    season,
    title: "Demo Show",
    aliases: [],
    confirmSingleSeasonFeed: true,
    ...over,
});
const js = (pattern: string) => new RegExp(pattern.replace(/^\(\?is\)/, ""), "is");
function nativeJs(title: string, binding: RssBinding): boolean {
    const filter = compileRssFilter(binding, config);
    return js(filter.include).test(title) && !js(filter.exclude).test(title);
}

describe("persisted RSS patterns are engine-neutral", () => {
    it("uses no engine-dependent shorthands (\\b \\d \\s \\w differ between Python and JS)", () => {
        const filter = compileRssFilter(
            bind(2, { episodeStart: 1, episodeEnd: 12, aliases: ["Alias.X"] }),
            {
                ...config,
                fansubKeywords: ["组"],
                qualityKeywords: ["1080p"],
                excludeKeywords: ["特别版"],
            },
        );
        for (const pattern of [filter.include, filter.exclude])
            expect(pattern).not.toMatch(/(?<!\\)(?:\\\\)*\\[bBdDsSwW]/);
    });
    it("keeps the maximum 200-episode window inside the persisted pattern budget", () => {
        expect(() =>
            compileRssFilter(bind(2, { episodeStart: 1, episodeEnd: 200 }), config),
        ).not.toThrow();
    });
});

describe("sequel-season notation", () => {
    it.each([
        ["Demo Show 2nd Season - 05 [1080p]", 2],
        ["Demo Show 3rd Season - 05 [1080p]", 3],
        ["Demo Show 4th Season - 05 [1080p]", 4],
        ["Demo Show 12th Season - 05 [1080p]", 12],
    ])("maps ordinal English notation to its own season: %s", (title, season) => {
        expect(evaluateRssTitle(title, bind(1), config).decision).toBe("reject");
        expect(nativeJs(title, bind(1))).toBe(false);
        expect(evaluateRssTitle(title, bind(season), config).decision).toBe("allow");
        expect(nativeJs(title, bind(season))).toBe(true);
    });
    it.each([
        "Demo Show シーズン2 - 05 [1080p]",
        "Demo Show シーズン２ - 05 [1080p]",
        "Demo Show S２E05 [1080p]",
        "Demo Show Season２ - 05 [1080p]",
        "Demo Show 第２季 - 05 [1080p]",
        "某番剧S2E05 [1080p]",
        "某番剧Season2 - 05",
    ])("maps fullwidth / katakana / glued notation to season 2: %s", (title) => {
        const target = title.startsWith("某") ? "某番剧" : "Demo Show";
        const one = bind(1, { title: target });
        const two = bind(2, { title: target });
        expect(evaluateRssTitle(title, one, config).decision).toBe("reject");
        expect(evaluateRssTitle(title, two, config).decision).toBe("allow");
        expect(nativeJs(title, one)).toBe(false);
        expect(nativeJs(title, two)).toBe(true);
    });
    it.each([
        "Demo Show 2期 - 05 [1080p]",
        "Demo Show 二期 - 05 [1080p]",
        "Demo Show Part 2 - 05 [1080p]",
        "Demo Show Cour 2 - 05 [1080p]",
        "Demo Show 后半 - 05 [1080p]",
        "Demo Show 第2部分 - 05 [1080p]",
        "Demo Show 第2章 - 05 [1080p]",
        "[整理搬运] Demo Show：TV动画+OVA篇+小说",
    ])("never treats unmapped sequel notation as an unmarked target season: %s", (title) => {
        for (const season of [1, 2]) {
            expect(evaluateRssTitle(title, bind(season), config).decision).toBe("uncertain");
            expect(nativeJs(title, bind(season))).toBe(false);
        }
    });
    it("rejects unrelated entries of a shared feed instead of leaving them uncertain", () => {
        // Otherwise one unrelated release with unusual notation keeps every draft of the feed unready.
        for (const title of [
            "[组] Other Show Part 2 - 05 [1080p]",
            "[组] Other Show 2期 - 05",
            "[组] Other Show OVA 01",
        ])
            expect(evaluateRssTitle(title, bind(2), config).decision).toBe("reject");
    });
    it("requires the configured keyword groups before anything can become uncertain", () => {
        const rules = { ...config, qualityKeywords: ["1080p"] };
        expect(evaluateRssTitle("Demo Show Part 2 - 05 [720p]", bind(2), rules).decision).toBe(
            "reject",
        );
        expect(evaluateRssTitle("Demo Show Part 2 - 05 [1080p]", bind(2), rules).decision).toBe(
            "uncertain",
        );
    });
    it("keeps verified season notation working", () => {
        expect(evaluateRssTitle("Demo Show 第二期 - 05", bind(2), config).decision).toBe("allow");
        expect(evaluateRssTitle("Demo Show 第二期 - 05", bind(1), config).decision).toBe("reject");
        expect(evaluateRssTitle("Demo Show S02E05", bind(2), config).decision).toBe("allow");
        expect(evaluateRssTitle("Demo Show - 05", bind(1), config).decision).toBe("allow");
    });
});

describe("compact episode windows match exactly their numbers", () => {
    const windows: Array<[number, number]> = [
        [1, 1],
        [1, 9],
        [1, 12],
        [8, 11],
        [9, 10],
        [10, 99],
        [13, 15],
        [99, 101],
        [95, 205],
        [101, 112],
        [1, 200],
        [250, 449],
        [999, 1001],
        [9800, 9999],
    ];
    it.each(windows)(
        "window %i-%i accepts only its own episodes (E, [nn], 第nn集, ' - nn')",
        (a, b) => {
            const value = bind(2, { episodeStart: a, episodeEnd: b });
            const lo = Math.max(1, a - 3);
            const forms = (n: number) => [
                `Demo Show S02E${String(n).padStart(2, "0")}`,
                `Demo Show S02 [${String(n).padStart(2, "0")}]`,
                `Demo Show S02 第${n}集`,
                `Demo Show S02 - ${String(n).padStart(2, "0")}`,
            ];
            for (let n = lo; n <= b + 3; n++)
                for (const title of forms(n)) {
                    const inside = n >= a && n <= b;
                    expect(nativeJs(title, value), `${title} in ${a}-${b}`).toBe(inside);
                    expect(evaluateRssTitle(title, value, config).decision === "allow", title).toBe(
                        inside,
                    );
                }
        },
    );
    it("matches every window of 1..40 (exhaustive) like a brute-force definition", () => {
        for (let a = 1; a <= 40; a++)
            for (let b = a; b <= Math.min(40, a + 30); b++) {
                const value = bind(2, { episodeStart: a, episodeEnd: b });
                const filter = compileRssFilter(value, config);
                const include = js(filter.include);
                for (let n = 1; n <= 43; n++)
                    expect(include.test(`Demo Show S02E${n}`), `E${n} in ${a}-${b}`).toBe(
                        n >= a && n <= b,
                    );
            }
    });
    it("tolerates zero-padded and versioned episode numbers", () => {
        const value = bind(2, { episodeStart: 5, episodeEnd: 7 });
        expect(nativeJs("Demo Show S02E006", value)).toBe(true);
        expect(nativeJs("Demo Show S02E06v2", value)).toBe(true);
        expect(nativeJs("Demo Show S02E16", value)).toBe(false);
    });
});

const python = spawnSync("python3", ["--version"], { encoding: "utf8" });
const hasPython = python.status === 0;
const PARITY: Array<[number, string]> = [
    [2, "某番剧S02E05 [1080p]"],
    [1, "某番剧S02E05 [1080p]"],
    [1, "某番剧S01E05 [1080p]"],
    [2, "某番剧S01E05 [1080p]"],
    [2, "[组]某番剧Season2 - 05"],
    [1, "[组]某番剧Season2 - 05"],
    [2, "某番剧第2季05"],
    [1, "某番剧第2季05"],
    [2, "某番剧第二季05"],
    [2, "某番剧S02集"],
    [1, "[整理搬运] 某番剧：TV动画+OVA篇+小说"],
    [2, "某番剧S02 OVA篇"],
    [1, "某番剧 2nd Season - 05"],
    [2, "某番剧 2nd Season - 05"],
    [2, "某番剧 S02E05 1080p"],
    [1, "某番剧 - 05"],
    [2, "某番剧第2季第05话"],
    [2, "某番剧 S02 [01-12] 合集"],
    [1, "某番剧　第二期　05"],
    [1, "某番剧Part 2 05"],
];
describe("Python re parity (the engine NASTool actually uses)", () => {
    it.skipIf(!hasPython)(
        "JS preview and Python re.search agree on CJK-adjacent markers (requires python3)",
        () => {
            const rows = PARITY.map(([season, title]) => {
                const filter = compileRssFilter(bind(season, { title: "某番剧" }), config);
                return { title, include: filter.include, exclude: filter.exclude, season };
            });
            const script =
                "import json,re,sys\nrows=json.load(sys.stdin)\nprint(json.dumps([bool(re.search(r['include'],r['title'],re.I)) and not re.search(r['exclude'],r['title'],re.I) for r in rows]))";
            const result = spawnSync("python3", ["-c", script], {
                input: JSON.stringify(rows),
                encoding: "utf8",
            });
            expect(result.status, result.stderr).toBe(0);
            const pythonVerdicts: boolean[] = JSON.parse(result.stdout);
            const disagreements = rows
                .map((row, index) => ({
                    season: row.season,
                    title: row.title,
                    js: nativeJs(row.title, bind(row.season, { title: "某番剧" })),
                    python: pythonVerdicts[index],
                }))
                .filter((row) => row.js !== row.python);
            expect(disagreements).toEqual([]);
        },
    );
});
