import { describe, expect, it } from "vitest";
import type { RssTemplateConfig } from "@trakt-dashboard/types";
import { findExactCreatedTask, parseNasRssListing } from "../services/rss-nas.js";

// Response shape taken from the NASTool 3.4.1 APPLICATION SOURCE, not from the earlier static summary:
//   web/apiv1.py RssList.post -> {"code": 0, "success": False, "data": {"tasks": [...], "parsers": [...]}}
//   app/rsschecker.py init_config builds each task: address/parser are already lists, state/proxy are
//   booleans, the filter group id is the key "filter", download_setting falls back to "".
const sourceTask = (over: Record<string, unknown> = {}) => ({
    id: 7,
    name: "Dash#7 · 某番剧 S02",
    address: ["https://mikanani.me/RSS/Bangumi?bangumiId=42"],
    proxy: false,
    parser: [1],
    interval: 30,
    uses: "D",
    uses_text: "下载",
    include: "(?is)^(?=.*(?:某番剧)).*$",
    exclude: "(?is)(?:OVA)",
    filter: "",
    filter_name: "",
    update_time: "2026-10-12 12:00:00",
    counter: 0,
    state: false,
    save_path: "/downloads",
    download_setting: "",
    recognization: "Y",
    over_edition: 0,
    sites: { rss_sites: [], search_sites: [] },
    filter_args: { restype: "", pix: "", team: "" },
    ...over,
});
const parser = { id: 1, name: "XML", type: "XML", format: "{}", params: "", note: "" };
const sourceList = (tasks: unknown[] = [sourceTask()], parsers: unknown[] = [parser]) => ({
    code: 0,
    success: false,
    data: { tasks, parsers },
});
const config: RssTemplateConfig = {
    parserId: 1,
    filterGroupId: null,
    downloadSettingId: null,
    interval: 30,
    proxy: false,
    savePath: "/downloads",
    fansubKeywords: [],
    languageKeywords: [],
    qualityKeywords: [],
    excludeKeywords: [],
    excludeBatch: true,
};
const filter = { include: sourceTask().include, exclude: sourceTask().exclude };
const first = (value: unknown) => parseNasRssListing(value).tasks[0];

describe("NASTool 3.4.1 list response as the source actually returns it", () => {
    it("reads tasks and parsers from the nested data object", () => {
        const listing = parseNasRssListing(sourceList());
        expect(listing.parsers).toEqual([{ id: 1, name: "XML" }]);
        expect(listing.tasks[0]).toMatchObject({
            id: 7,
            addresses: ["https://mikanani.me/RSS/Bangumi?bangumiId=42"],
            parsers: [1],
            interval: 30,
            uses: "D",
            enabled: false,
            savePath: "/downloads",
            proxy: false,
            configurationVerified: true,
        });
    });
    it("reads state and proxy as booleans (the source stores Y/1/True as true)", () => {
        expect(first(sourceList([sourceTask({ state: true, proxy: true })]))).toMatchObject({
            enabled: true,
            proxy: true,
        });
    });
    it("rejects the earlier assumed top-level shape instead of treating it as data", () => {
        expect(() =>
            parseNasRssListing({ success: false, tasks: [sourceTask()], parsers: [parser] }),
        ).toThrow();
    });
    it.each([
        { code: 403, success: false, message: "denied" },
        { code: 1, success: false, data: { tasks: [sourceTask()], parsers: [parser] } },
        { code: 0, success: false, data: null },
        { code: 0, success: false, data: { tasks: null, parsers: [] } },
    ])("never treats an error or empty-looking body as data: %j", (body) => {
        expect(() => parseNasRssListing(body)).toThrow();
    });
    it("keeps rejecting unsafe task identities for the whole listing", () => {
        expect(() => parseNasRssListing(sourceList([sourceTask({ id: 0 })]))).toThrow();
        expect(() => parseNasRssListing(sourceList([sourceTask({ parser: [1, 2] })]))).toThrow();
    });
});

describe("filter group semantics (app/filter.py: empty = NAS default group, -1 = no filtering)", () => {
    it.each([
        ["", "default", null],
        [null, "default", null],
        [0, "default", null],
        [-1, "none", null],
        ["-1", "none", null],
        [3, "group", 3],
        ["3", "group", 3],
    ])("maps filter %j to %s", (value, mode, id) => {
        expect(first(sourceList([sourceTask({ filter: value })]))).toMatchObject({
            filterMode: mode,
            filterGroupId: id,
            configurationVerified: true,
        });
    });
    it.each(["0", "abc", -2, false, undefined, {}])(
        "does not infer a default filter group from %j",
        (value) => {
            expect(first(sourceList([sourceTask({ filter: value })]))).toMatchObject({
                filterMode: "unknown",
                filterGroupId: null,
                configurationVerified: false,
            });
        },
    );
    it("does not let one odd filter value hide every other task", () => {
        const listing = parseNasRssListing(
            sourceList([
                sourceTask({ id: 8, filter: "abc" }),
                sourceTask({ id: 9, name: "Dash#9", filter: 2 }),
            ]),
        );
        expect(listing.tasks.map((t) => [t.id, t.configurationVerified])).toEqual([
            [8, false],
            [9, true],
        ]);
    });
    it("does not claim a filter -1 task as a default-group creation readback", () => {
        const [task] = parseNasRssListing(sourceList([sourceTask({ filter: -1 })])).tasks;
        expect(
            findExactCreatedTask([task], "Dash#7 · 某番剧 S02", task.addresses[0], config, filter),
        ).toBeNull();
    });
    it("claims a created task only when the filter mode matches the template", () => {
        const defaultGroup = parseNasRssListing(sourceList()).tasks;
        const url = defaultGroup[0].addresses[0];
        const name = "Dash#7 · 某番剧 S02";
        expect(findExactCreatedTask(defaultGroup, name, url, config, filter)?.id).toBe(7);
        expect(
            findExactCreatedTask(defaultGroup, name, url, { ...config, filterGroupId: 3 }, filter),
        ).toBeNull();
        const grouped = parseNasRssListing(sourceList([sourceTask({ filter: "3" })])).tasks;
        expect(
            findExactCreatedTask(grouped, name, url, { ...config, filterGroupId: 3 }, filter)?.id,
        ).toBe(7);
        expect(findExactCreatedTask(grouped, name, url, config, filter)).toBeNull();
    });
});

describe("field verification against what the source always emits", () => {
    it("treats a null include/exclude as the empty pattern (no filtering) and stays verified", () => {
        expect(first(sourceList([sourceTask({ include: null, exclude: null })]))).toMatchObject({
            include: "",
            exclude: "",
            configurationVerified: true,
        });
    });
    it.each(["include", "exclude", "save_path", "download_setting", "filter", "proxy", "interval"])(
        "an omitted %s key makes the task unverified instead of defaulting it",
        (key) => {
            const raw: Record<string, unknown> = sourceTask();
            delete raw[key];
            expect(first(sourceList([raw])).configurationVerified).toBe(false);
        },
    );
    it.each([
        ["a cron-style interval", { interval: "0 */2 * * *" }],
        ["an unrecognised download setting", { download_setting: "abc" }],
        ["a non-string save path", { save_path: 5 }],
        ["an unrecognised proxy value", { proxy: "maybe" }],
    ])("marks %s unverified without failing the listing", (_label, over) => {
        expect(first(sourceList([sourceTask(over)])).configurationVerified).toBe(false);
    });
    it.each([true, [30], "3e1", "0x1e", "30.0", " 30 ", "", null, 0, -1, 30.5, 86401])(
        "does not verify an interval coerced from %j",
        (interval) => {
            expect(first(sourceList([sourceTask({ interval })])).configurationVerified).toBe(false);
        },
    );
    it.each(["Y", "N", "True", "False", 0, 1, null, undefined])(
        "does not treat raw persisted state/proxy %j as a verified list boolean",
        (value) => {
            const task = first(sourceList([sourceTask({ state: value, proxy: value })]));
            expect(task.enabled).toBeNull();
            expect(task.configurationVerified).toBe(false);
        },
    );
    it("accepts an integer interval stored as text", () => {
        expect(first(sourceList([sourceTask({ interval: "30" })]))).toMatchObject({
            interval: 30,
            configurationVerified: true,
        });
    });
});
