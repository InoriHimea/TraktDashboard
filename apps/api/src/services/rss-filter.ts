import type {
    RssBinding,
    RssPreview,
    RssPreviewEntry,
    RssTemplateConfig,
} from "@trakt-dashboard/types";
import { z } from "zod";

const keywords = z.array(z.string().trim().min(1).max(80)).max(12);
export const rssBindingSchema = z
    .object({
        tmdbId: z.number().int().positive(),
        season: z.number().int().min(1).max(99),
        title: z.string().trim().min(1).max(120),
        aliases: keywords.default([]),
        confirmSingleSeasonFeed: z.boolean().default(false),
        episodeStart: z.number().int().min(1).max(9999).optional(),
        episodeEnd: z.number().int().min(1).max(9999).optional(),
    })
    .strict()
    .refine(
        (v) =>
            (v.episodeStart === undefined && v.episodeEnd === undefined) ||
            (v.episodeStart !== undefined &&
                v.episodeEnd !== undefined &&
                v.episodeEnd >= v.episodeStart &&
                v.episodeEnd - v.episodeStart < 200),
        "集数范围必须完整、递增且不超过200集",
    );

export const rssTemplateConfigSchema = z
    .object({
        parserId: z.number().int().positive(),
        filterGroupId: z.number().int().positive().nullable().default(null),
        downloadSettingId: z.number().int().positive().nullable().default(null),
        interval: z.number().int().positive().max(86400),
        proxy: z.boolean().default(false),
        savePath: z.string().trim().max(512).default(""),
        fansubKeywords: keywords.default([]),
        languageKeywords: keywords.default([]),
        qualityKeywords: keywords.default([]),
        excludeKeywords: keywords.default([]),
        excludeBatch: z.boolean().default(true),
    })
    .strict();

const ESCAPE = /[.*+?^${}()|[\]\\]/g;
const literal = (value: string) => value.replace(ESCAPE, "\\$&");
const alternatives = (values: string[]) => values.map(literal).join("|");
const DIGITS = "零一二三四五六七八九";
function chineseNumber(n: number): string {
    if (n < 10) return DIGITS[n];
    return `${n >= 20 ? DIGITS[Math.floor(n / 10)] : ""}十${n % 10 ? DIGITS[n % 10] : ""}`;
}
function parseChinese(value: string): number {
    if (/^\d+$/.test(value)) return Number(value);
    if (value.includes("十")) {
        const [tens, ones] = value.split("十");
        return (tens ? DIGITS.indexOf(tens) : 1) * 10 + (ones ? DIGITS.indexOf(ones) : 0);
    }
    return DIGITS.indexOf(value);
}

// Persisted patterns run in NASTool as Python `re.search(pattern, text, re.I)` (app/filter.py), while the
// preview runs in JavaScript. `\b \d \s \w` differ between those engines: Python's are Unicode-aware, so CJK
// text counts as word characters and "某番剧S02E05" has no `\b` before the S. Season exclusions then silently
// failed open on the NAS. Only explicit ASCII classes and lookarounds are used below, so both engines agree.
const DIGIT = "[0-9０-９]";
const AL = "[A-Za-z0-9０-９]";
const LB = `(?<!${AL})`;
const RB = `(?!${AL})`;
const WS = "[ \\t\\u3000]";
const ORD = "(?:st|nd|rd|th)";
const CJK_DIGIT = "[0-9０-９零一二三四五六七八九十]";
const SEASON_END = `(?:(?=E${DIGIT})|${RB})`;
const EPISODE_END = `(?:(?=v[0-9])|${RB})`;
const fullwidth = (n: number) =>
    String(n).replace(/[0-9]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
const halfwidth = (value: string) =>
    value.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
// A season number written with ASCII or fullwidth digits, optionally zero padded ("S2", "S02", "S２").
const seasonToken = (n: number) => `(?:0|０)?(?:${n}|${fullwidth(n)})`;
const ANY_SEASON = `(?:${[
    `${LB}S${DIGIT}{1,2}${SEASON_END}`,
    `${LB}Season${WS}*${DIGIT}{1,2}${RB}`,
    `${LB}${DIGIT}{1,2}${ORD}${WS}*Season${RB}`,
    `シーズン${WS}*${DIGIT}{1,2}${RB}`,
    `第${CJK_DIGIT}+[季期]`,
].join("|")})`;
const BATCH = `(?:全集|合集|${LB}(?:batch|complete)${RB}|\\[[0-9]{1,3}${WS}*[-~]${WS}*[0-9]{1,3}\\])`;
// Season-like notation that is NOT mapped to a TMDB season number. Such titles are never downloaded
// automatically and are shown as "uncertain" for a human to map.
const UNKNOWN_SEASON = `(?:${[
    `${LB}Season${WS}+(?!${DIGIT})[A-Za-z]+${RB}`,
    `${LB}Season${WS}*${DIGIT}{3,}${RB}`,
    `${LB}S(?:${DIGIT}{3,}|[IVX]{1,4})${SEASON_END}`,
    `${LB}(?:First|Second|Third|Fourth|Fifth|Sixth|Seventh|Eighth|Ninth|Tenth|Final)${WS}*Season${RB}`,
    `${LB}${DIGIT}{1,2}${ORD}${WS}*Cour${RB}`,
    `${LB}(?:Part|Cour)${WS}*${DIGIT}+${RB}`,
    `シーズン(?!${WS}*${DIGIT}{1,2}${RB})`,
    `第(?!${CJK_DIGIT}+[季期])[^ \\t\\u3000\\[\\]（）()]{1,8}[季期]`,
    `第${CJK_DIGIT}+(?:部分|部|章)`,
    `(?<![第0-9０-９])${DIGIT}{1,2}期`,
    "(?<![第0-9０-９零一二三四五六七八九十])[二三四五六七八九十]期",
    "(?:前|后|後)半",
    "最[终終][季章]",
].join("|")})`;
const UNMAPPED_EPISODE = `(?:${LB}(?:OVA|OAD|SP)[0-9]*${RB}|${LB}Specials?${RB}|特别篇|特別篇|番外|总集篇|總集篇|剧场版|劇場版)`;
const SEASON_NUMBER = new RegExp(
    [
        `${LB}S(${DIGIT}{1,2})${SEASON_END}`,
        `${LB}Season${WS}*(${DIGIT}{1,2})${RB}`,
        `${LB}(${DIGIT}{1,2})${ORD}${WS}*Season${RB}`,
        `シーズン${WS}*(${DIGIT}{1,2})${RB}`,
        `第(${CJK_DIGIT}+)[季期]`,
    ].join("|"),
    "gi",
);
function seasonNumbers(title: string): number[] {
    const values = new Set<number>();
    for (const m of title.matchAll(SEASON_NUMBER)) {
        const digits = m[1] ?? m[2] ?? m[3] ?? m[4];
        values.add(
            digits !== undefined ? Number(halfwidth(digits)) : parseChinese(halfwidth(m[5])),
        );
    }
    return [...values];
}

// Decimal integers lo..hi as a compact regex alternation (no leading zeros). Listing every episode number
// once per notation exceeded the persisted-pattern budget for a 200-episode window.
function sameLengthRange(lo: string, hi: string): string[] {
    if (!lo) return [""];
    if (lo[0] === hi[0])
        return sameLengthRange(lo.slice(1), hi.slice(1)).map((rest) => lo[0] + rest);
    const rest = lo.length - 1;
    const tail = rest === 0 ? "" : rest === 1 ? "[0-9]" : `[0-9]{${rest}}`;
    const out: string[] = [];
    let from = Number(lo[0]);
    let to = Number(hi[0]);
    if (!/^0*$/.test(lo.slice(1))) {
        out.push(...sameLengthRange(lo.slice(1), "9".repeat(rest)).map((r) => lo[0] + r));
        from++;
    }
    if (!/^9*$/.test(hi.slice(1))) {
        out.push(...sameLengthRange("0".repeat(rest), hi.slice(1)).map((r) => hi[0] + r));
        to--;
    }
    if (from <= to) out.push((from === to ? String(from) : `[${from}-${to}]`) + tail);
    return out;
}
function numberRange(start: number, end: number): string {
    const parts: string[] = [];
    for (let digits = String(start).length; digits <= String(end).length; digits++) {
        const lo = Math.max(start, 10 ** (digits - 1));
        const hi = Math.min(end, 10 ** digits - 1);
        parts.push(...sameLengthRange(String(lo), String(hi)));
    }
    return parts.join("|");
}

// Lookaheads for the work title/aliases and the user's fansub/language/quality keyword groups.
function requirementsOf(binding: RssBinding, config: RssTemplateConfig): string {
    const alias = [...new Set([binding.title, ...binding.aliases])];
    return [alias, config.fansubKeywords, config.languageKeywords, config.qualityKeywords]
        .filter((v) => v.length)
        .map((v) => `(?=.*(?:${alternatives(v)}))`)
        .join("");
}

export interface CompiledRssFilter {
    include: string;
    exclude: string;
}
export function compileRssFilter(
    bindingInput: RssBinding,
    configInput: RssTemplateConfig,
): CompiledRssFilter {
    const binding = rssBindingSchema.parse(bindingInput);
    const config = rssTemplateConfigSchema.parse(configInput);
    const n = binding.season;
    const cn = chineseNumber(n);
    const num = seasonToken(n);
    const han = `(?:${n}|${fullwidth(n)}|${cn})`;
    const target = `(?:${[
        `${LB}S${num}${SEASON_END}`,
        `${LB}Season${WS}*${num}${RB}`,
        `${LB}${num}${ORD}${WS}*Season${RB}`,
        `シーズン${WS}*${num}${RB}`,
        `第${han}[季期]`,
    ].join("|")})`;
    const other = `(?:${[
        `${LB}S(?!${num}${SEASON_END})${DIGIT}{1,2}${SEASON_END}`,
        `${LB}Season${WS}*(?!${num}${RB})${DIGIT}{1,2}${RB}`,
        `${LB}(?!${num}${ORD})${DIGIT}{1,2}${ORD}${WS}*Season${RB}`,
        `シーズン${WS}*(?!${num}${RB})${DIGIT}{1,2}${RB}`,
        `第(?!${han}[季期])${CJK_DIGIT}+[季期]`,
    ].join("|")})`;
    const requirements = requirementsOf(binding, config);
    const season = binding.confirmSingleSeasonFeed
        ? `(?:(?=.*${target})|(?!.*${ANY_SEASON}))`
        : `(?=.*${target})`;
    let episode = "";
    if (binding.episodeStart !== undefined && binding.episodeEnd !== undefined) {
        const numbers = `0*(?:${numberRange(binding.episodeStart, binding.episodeEnd)})`;
        episode = `(?=.*(?:(?:${LB}S[0-9]{1,4}E|${LB}(?:E|EP${WS}*))(?:${numbers})${EPISODE_END}|\\[(?:${numbers})(?:v[0-9])?\\]|第(?:${numbers})[集话話]|${WS}-${WS}(?:${numbers})${EPISODE_END}))`;
    }
    const excludeParts = [other, UNKNOWN_SEASON, UNMAPPED_EPISODE];
    if (config.excludeBatch) excludeParts.push(BATCH);
    if (config.excludeKeywords.length)
        excludeParts.push(`(?:${alternatives(config.excludeKeywords)})`);
    const include = `(?is)^${requirements}${season}${episode}.*$`;
    const exclude = `(?is)(?:${excludeParts.join("|")})`;
    if (include.length + exclude.length > 6000)
        throw new Error("过滤条件过长，请缩小模板和集数范围");
    return { include, exclude };
}

function asJavascript(pattern: string): RegExp {
    return new RegExp(pattern.replace(/^\(\?is\)/, ""), "is");
}

export function evaluateRssTitle(
    title: string,
    binding: RssBinding,
    config: RssTemplateConfig,
): RssPreviewEntry {
    if (!title || title.length > 2000)
        return { title: title.slice(0, 200), decision: "reject", reason: "标题为空或过长" };
    // A title that is not about this work (or lacks the required fansub/language/quality) is simply
    // rejected. Only titles of the target work may become "uncertain"; otherwise unrelated entries of a
    // shared feed would keep every draft from ever becoming ready.
    if (!asJavascript(`(?is)^${requirementsOf(binding, config)}.*$`).test(title))
        return {
            title,
            decision: "reject",
            reason: "不是目标作品，或缺少所需别名/字幕组/语言/画质",
        };
    const seasons = seasonNumbers(title);
    if (seasons.some((n) => n !== binding.season))
        return { title, decision: "reject", reason: "明确属于其它季或同时标记多个季" };
    if (new RegExp(UNKNOWN_SEASON, "i").test(title))
        return { title, decision: "uncertain", reason: "季标记格式尚未支持，需要确认映射" };
    if (new RegExp(UNMAPPED_EPISODE, "i").test(title))
        return {
            title,
            decision: "uncertain",
            reason: "特别篇/OVA等尚未映射到目标季集，需要人工确认",
        };
    if (!seasons.length && !binding.confirmSingleSeasonFeed) {
        return { title, decision: "uncertain", reason: "无明确季标记，且未确认该feed仅对应目标季" };
    }
    const compiled = compileRssFilter(binding, config);
    if (asJavascript(compiled.exclude).test(title))
        return { title, decision: "reject", reason: "命中排除条件或合集策略" };
    if (!asJavascript(compiled.include).test(title))
        return { title, decision: "reject", reason: "作品别名、字幕/画质或集数范围不匹配" };
    return {
        title,
        decision: "allow",
        reason: seasons.length ? "作品及明确季标记匹配" : "已确认单季feed且模板条件匹配",
    };
}

export function previewRssTitles(
    titles: string[],
    binding: RssBinding,
    config: RssTemplateConfig,
): RssPreview {
    const compiled = compileRssFilter(binding, config);
    const entries = titles.slice(0, 100).map((title) => evaluateRssTitle(title, binding, config));
    return {
        ...compiled,
        entries,
        allowed: entries.filter((v) => v.decision === "allow").length,
        rejected: entries.filter((v) => v.decision === "reject").length,
        uncertain: entries.filter((v) => v.decision === "uncertain").length,
    };
}
