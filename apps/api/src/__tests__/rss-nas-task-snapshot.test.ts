import { describe, expect, it } from "vitest";
import { snapshotNasRssTask } from "../services/rss-nas-task-snapshot.js";

const task = (over: Record<string, unknown> = {}) => ({
    id: 42,
    name: "SYNTHETIC_PRIVATE_TASK",
    address: ["https://rss.example.test/feed?token=SYNTHETIC_PRIVATE_FEED"],
    parser: [7],
    interval: "30",
    uses: "D",
    uses_text: "下载",
    state: true,
    proxy: false,
    include: "SYNTHETIC_PRIVATE_INCLUDE",
    exclude: "",
    filter: "1000",
    filter_name: "",
    download_setting: 1,
    save_path: "/SYNTHETIC_PRIVATE_PATH",
    recognization: "Y",
    over_edition: 0,
    sites: { rss_sites: [], search_sites: [] },
    filter_args: { restype: "", pix: "", team: "" },
    counter: "4",
    update_time: "2026-10-27 00:00:00",
    ...over,
});

describe("full NAS task configuration snapshots", () => {
    it("preserves the existing DTO and adds an opaque configuration digest", () => {
        const value = snapshotNasRssTask(task());
        expect(value.task).toMatchObject({
            id: 42,
            interval: 30,
            enabled: true,
            configurationVerified: true,
        });
        expect(value.configurationDigest).toMatch(/^[a-f0-9]{64}$/);
        expect(value.configurationDigest).not.toContain("SYNTHETIC_PRIVATE");
    });
    it("canonicalizes object key order, including nested filter configuration", () => {
        const reversed = Object.fromEntries(Object.entries(task()).reverse());
        reversed.filter_args = { team: "", pix: "", restype: "" };
        expect(snapshotNasRssTask(reversed).configurationDigest).toBe(
            snapshotNasRssTask(task()).configurationDigest,
        );
    });
    it("excludes only counters, update time and the separately checked state", () => {
        expect(
            snapshotNasRssTask(task({ counter: 9, update_time: "later", state: false }))
                .configurationDigest,
        ).toBe(snapshotNasRssTask(task()).configurationDigest);
    });
    it.each([
        ["id", 43],
        ["name", "changed"],
        ["address", ["https://rss.example.test/changed"]],
        ["parser", [8]],
        ["interval", 40],
        ["uses_text", "changed"],
        ["proxy", true],
        ["include", "changed"],
        ["exclude", "changed"],
        ["filter", 2],
        ["filter_name", "changed"],
        ["download_setting", 2],
        ["save_path", "/changed"],
        ["recognization", "N"],
        ["over_edition", 1],
        ["sites", null],
        ["filter_args", { team: "changed" }],
    ])("binds %s rather than silently dropping it", (key, value) => {
        expect(snapshotNasRssTask(task({ [key as string]: value })).configurationDigest).not.toBe(
            snapshotNasRssTask(task()).configurationDigest,
        );
    });
    it.each(Object.keys(task()))("requires the complete field %s", (key) => {
        const value: Record<string, unknown> = task();
        delete value[key];
        expect(() => snapshotNasRssTask(value)).toThrow("NAS任务完整配置不符合受控格式");
    });
    it.each([
        { unknown: "new server setting" },
        { state: "false" },
        { proxy: null },
        { uses: "R" },
        { address: ["a", "b"], parser: [1, 2] },
        { address: [] },
        { parser: [0] },
        { id: 0 },
        { interval: "0" },
        { interval: "86401" },
        { interval: NaN },
        { recognization: "unknown" },
        { filter: "unknown" },
        { counter: -1 },
        { update_time: null },
        { sites: undefined },
        { filter_args: undefined },
        { sites: new Date() },
        { sites: { unsafe: Infinity } },
        { filter_args: () => "bad" },
        { sites: Array.from({ length: 129 }, () => "x") },
        { sites: { large: "x".repeat(6001) } },
    ])("rejects unsupported or incomplete configuration", (over) => {
        expect(() => snapshotNasRssTask(task(over))).toThrow("NAS任务完整配置不符合受控格式");
    });
    it("bounds recursion and never returns private error content", () => {
        const nested: Record<string, unknown> = {};
        nested.self = nested;
        expect(() => snapshotNasRssTask(task({ sites: nested }))).toThrow(
            /^NAS任务完整配置不符合受控格式$/,
        );
    });
    it("does not inspect a nested getter", () => {
        let reads = 0;
        const sites = Object.defineProperty({}, "secret", {
            enumerable: true,
            get() {
                reads++;
                throw new Error("SYNTHETIC_PRIVATE");
            },
        });
        expect(() => snapshotNasRssTask(task({ sites }))).toThrow(
            /^NAS任务完整配置不符合受控格式$/,
        );
        expect(reads).toBe(0);
    });
    it.each(["", "-1", "1000", 2])("keeps modeled filter semantics: %s", (filter) => {
        expect(
            snapshotNasRssTask(task({ filter, sites: null, filter_args: null })).task
                .configurationVerified,
        ).toBe(true);
    });
});
