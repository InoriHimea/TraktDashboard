import { describe, expect, it } from "vitest";
import type { RssBinding, RssTemplateConfig } from "@trakt-dashboard/types";
import {
    compileRssFilter,
    evaluateRssTitle,
    previewRssTitles,
    rssBindingSchema,
} from "../services/rss-filter.js";

const binding: RssBinding = {
    tmdbId: 42,
    season: 2,
    title: "测试番剧",
    aliases: ["Test Show"],
    confirmSingleSeasonFeed: false,
};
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

describe("persistent RSS season filter", () => {
    it.each([
        "测试番剧 S02E01 1080p",
        "测试番剧 第二季 [01]",
        "Test Show Season 2 E01",
        "测试番剧 第2季 第1集",
    ])("allows an explicit target season: %s", (title) => {
        expect(evaluateRssTitle(title, binding, config).decision).toBe("allow");
    });
    it.each([
        "测试番剧 S01E01",
        "测试番剧 S03E01",
        "测试番剧 第一季 [01]",
        "Test Show Season 3 E01",
        "测试番剧 S01 S02 合集",
    ])("rejects another season or contradictory markers: %s", (title) => {
        expect(
            evaluateRssTitle(title, { ...binding, confirmSingleSeasonFeed: true }, config).decision,
        ).toBe("reject");
    });
    it("does not use an upload date to infer the media season", () => {
        expect(evaluateRssTitle("测试番剧 [01] 2026-10-12", binding, config).decision).toBe(
            "uncertain",
        );
    });
    it("allows an unmarked title only after explicit single-season feed confirmation", () => {
        expect(
            evaluateRssTitle("测试番剧 [01]", { ...binding, confirmSingleSeasonFeed: true }, config)
                .decision,
        ).toBe("allow");
    });
    it("keeps unsupported season notation uncertain", () => {
        expect(
            evaluateRssTitle(
                "测试番剧 Season III [01]",
                { ...binding, confirmSingleSeasonFeed: true },
                config,
            ).decision,
        ).toBe("uncertain");
    });
    it.each([
        "测试番剧 S100E01",
        "测试番剧 Season 100 E01",
        "测试番剧 SI [01]",
        "测试番剧 SV [01]",
        "测试番剧 第两季 [01]",
        "测试番剧 S02 OVA 01",
        "测试番剧 S02 SP01",
        "测试番剧 S02 特别篇",
    ])("blocks unmapped notation in preview and future native matches: %s", (title) => {
        const value = { ...binding, confirmSingleSeasonFeed: true };
        expect(evaluateRssTitle(title, value, config).decision).toBe("uncertain");
        const native = compileRssFilter(value, config);
        const include = new RegExp(native.include.replace(/^\(\?is\)/, ""), "is");
        const exclude = new RegExp(native.exclude.replace(/^\(\?is\)/, ""), "is");
        expect(include.test(title) && !exclude.test(title)).toBe(false);
    });
    it("rejects batches and literal user exclusions", () => {
        expect(evaluateRssTitle("测试番剧 S02 [01-12]", binding, config).decision).toBe("reject");
        expect(
            evaluateRssTitle("测试番剧 S02E01 特别版", binding, {
                ...config,
                excludeKeywords: ["特别版"],
            }).decision,
        ).toBe("reject");
    });
    it("combines keyword groups with AND and alternatives within groups", () => {
        const rules = { ...config, fansubKeywords: ["组A", "组B"], qualityKeywords: ["1080p"] };
        expect(evaluateRssTitle("组B 测试番剧 S02E01 1080p", binding, rules).decision).toBe(
            "allow",
        );
        expect(evaluateRssTitle("组B 测试番剧 S02E01 720p", binding, rules).decision).toBe(
            "reject",
        );
    });
    it("escapes media and keyword regex metacharacters", () => {
        const value = { ...binding, title: "A+B (TV)", aliases: [] };
        expect(evaluateRssTitle("A+B (TV) S02E01", value, config).decision).toBe("allow");
        expect(evaluateRssTitle("AAAB TV S02E01", value, config).decision).toBe("reject");
    });
    it("persists episode bounds instead of filtering only the current snapshot", () => {
        const value = { ...binding, episodeStart: 13, episodeEnd: 15 };
        const native = compileRssFilter(value, config);
        const persisted = new RegExp(native.include.replace(/^\(\?is\)/, ""), "is");
        expect(persisted.test("测试番剧 S02E14 1080p")).toBe(true);
        expect(persisted.test("测试番剧 S02E01 1080p")).toBe(false);
        expect(evaluateRssTitle("测试番剧 S02E15", value, config).decision).toBe("allow");
    });
    it("requires a bounded explicit range for absolute episode numbering", () => {
        const value = {
            ...binding,
            confirmSingleSeasonFeed: true,
            episodeStart: 101,
            episodeEnd: 112,
        };
        expect(evaluateRssTitle("测试番剧 [105]", value, config).decision).toBe("allow");
        expect(evaluateRssTitle("测试番剧 [013]", value, config).decision).toBe("reject");
    });
    it("limits input, regex size and preview output", () => {
        expect(
            rssBindingSchema.safeParse({ ...binding, episodeStart: 1, episodeEnd: 9999 }).success,
        ).toBe(false);
        expect(rssBindingSchema.safeParse({ ...binding, episodeStart: 1 }).success).toBe(false);
        expect(evaluateRssTitle("x".repeat(2001), binding, config).decision).toBe("reject");
        expect(
            previewRssTitles(Array(150).fill("测试番剧 S02E01"), binding, config).entries,
        ).toHaveLength(100);
    });
    it("reports all three decisions, without claiming uncertain titles are downloaded", () => {
        const result = previewRssTitles(
            ["测试番剧 S02E01", "测试番剧 S01E01", "测试番剧 [01]"],
            binding,
            config,
        );
        expect(result).toMatchObject({ allowed: 1, rejected: 1, uncertain: 1 });
        expect(result.include).toContain("(?is)");
    });
});
