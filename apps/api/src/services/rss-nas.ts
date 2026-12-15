import type { RssTemplateConfig } from "@trakt-dashboard/types";
import type { CompiledRssFilter } from "./rss-filter.js";
import { readNasJson } from "./rss-http.js";

export interface NasRssCredentials {
    origin: string;
    readToken: string | null;
    sessionCookie: string | null;
}
export interface NasRssTask {
    id: number;
    name: string;
    addresses: string[];
    parsers: number[];
    interval: number;
    uses: string;
    enabled: boolean | null;
    include: string;
    exclude: string;
    filterMode: "default" | "none" | "group" | "unknown";
    filterGroupId: number | null;
    downloadSettingId: number | null;
    savePath: string;
    proxy: boolean;
    configurationVerified: boolean;
}
export interface NasRssListing {
    tasks: NasRssTask[];
    parsers: Array<{ id: number; name: string }>;
}

function record(v: unknown): Record<string, unknown> {
    if (!v || typeof v !== "object" || Array.isArray(v))
        throw new Error("NAS对象结构不符合当前契约");
    return v as Record<string, unknown>;
}
function positiveId(v: unknown): number {
    const id = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
    if (typeof id !== "number" || !Number.isInteger(id) || id <= 0 || id > 2_147_483_647)
        throw new Error("NAS任务/解析器ID不是正整数");
    return id;
}
function idOrNull(v: unknown): number | null | undefined {
    if (v === null || v === "" || v === 0 || v === "0") return null;
    try {
        return positiveId(v);
    } catch {
        return undefined;
    }
}
function filterValue(v: unknown): Pick<NasRssTask, "filterMode" | "filterGroupId"> {
    if (v === -1 || v === "-1") return { filterMode: "none", filterGroupId: null };
    if (v === null || v === "" || v === 0) return { filterMode: "default", filterGroupId: null };
    const id = idOrNull(v);
    if (id === undefined || id === null) return { filterMode: "unknown", filterGroupId: null };
    return { filterMode: "group", filterGroupId: id };
}
function listValue(v: unknown): unknown[] {
    if (Array.isArray(v)) return v;
    if (typeof v === "string") {
        if (v.startsWith("[")) {
            try {
                const parsed: unknown = JSON.parse(v);
                if (Array.isArray(parsed)) return parsed;
            } catch {
                /* invalid list below */
            }
            throw new Error("NAS数组字段不是有效JSON");
        }
        return v ? [v] : [];
    }
    throw new Error("NAS地址/解析器字段不是可识别数组");
}
function text(v: unknown): string {
    return typeof v === "string" ? v : "";
}
function enabledValue(v: unknown): boolean | null {
    return typeof v === "boolean" ? v : null;
}

export function parseNasRssListing(value: unknown): NasRssListing {
    const body = record(value);
    // NASTool 3.4.1's source returns code=0, success=False and nested data.
    // A false-success flag alone is not evidence of a successful list response.
    if (body.code !== 0) throw new Error("NAS列表返回错误或缺少受控状态码");
    const data = record(body.data);
    if (!Array.isArray(data.tasks) || !Array.isArray(data.parsers) || data.tasks.length > 2000) {
        throw new Error("NAS列表未提供受控tasks/parsers结构，不能将失败当空列表");
    }
    const tasks = data.tasks.map((v): NasRssTask => {
        const row = record(v);
        const addresses = listValue(row.address).map((v) => {
            if (typeof v !== "string") throw new Error("NAS地址字段无效");
            return v;
        });
        const parsers = listValue(row.parser).map(positiveId);
        if (!addresses.length || addresses.length !== parsers.length)
            throw new Error("NAS feed/parser数量不一致");
        const enabled = enabledValue(row.state);
        const proxy = enabledValue(row.proxy);
        const filter = filterValue(row.filter);
        const downloadSettingId = idOrNull(row.download_setting);
        const interval =
            typeof row.interval === "number" ||
            (typeof row.interval === "string" && /^[0-9]+$/.test(row.interval))
                ? Number(row.interval)
                : 0;
        return {
            id: positiveId(row.id),
            name: text(row.name),
            addresses,
            parsers,
            interval,
            uses: text(row.uses),
            enabled,
            include: text(row.include),
            exclude: text(row.exclude),
            ...filter,
            downloadSettingId: downloadSettingId ?? null,
            savePath: text(row.save_path),
            proxy: proxy === true,
            configurationVerified:
                (typeof row.include === "string" || row.include === null) &&
                (typeof row.exclude === "string" || row.exclude === null) &&
                typeof row.save_path === "string" &&
                downloadSettingId !== undefined &&
                filter.filterMode !== "unknown" &&
                enabled !== null &&
                proxy !== null &&
                Number.isInteger(interval) &&
                interval > 0 &&
                interval <= 86400,
        };
    });
    const parsers = data.parsers.map((v) => {
        const row = record(v);
        return { id: positiveId(row.id), name: text(row.name) };
    });
    return { tasks, parsers };
}

export function buildDisabledNasTask(
    name: string,
    feedUrl: string,
    config: RssTemplateConfig,
    filter: CompiledRssFilter,
) {
    if (!name || name.length > 200 || !filter.include || !filter.exclude)
        throw new Error("NAS创建任务缺少名称或持久过滤条件");
    positiveId(config.parserId);
    return {
        // No old/missing task ID is copied from a template. This is a deliberate new task.
        name,
        address_parser: { address_1: feedUrl, parser_1: String(config.parserId) },
        interval: config.interval,
        uses: "D",
        state: "N",
        include: filter.include,
        exclude: filter.exclude,
        rule: config.filterGroupId === null ? "" : String(config.filterGroupId),
        save_path: config.savePath,
        download_setting: config.downloadSettingId === null ? "" : String(config.downloadSettingId),
        proxy: config.proxy ? 1 : 0,
    };
}

export function findExactCreatedTask(
    tasks: NasRssTask[],
    name: string,
    feedUrl: string,
    config: RssTemplateConfig,
    filter: CompiledRssFilter,
): NasRssTask | null {
    const matches = tasks.filter(
        (t) =>
            t.configurationVerified &&
            t.name === name &&
            t.addresses.length === 1 &&
            t.addresses[0] === feedUrl &&
            t.parsers.length === 1 &&
            t.parsers[0] === config.parserId &&
            t.uses === "D" &&
            t.enabled === false &&
            t.include === filter.include &&
            t.exclude === filter.exclude &&
            t.filterMode === (config.filterGroupId === null ? "default" : "group") &&
            t.filterGroupId === config.filterGroupId &&
            t.downloadSettingId === config.downloadSettingId &&
            t.interval === config.interval &&
            t.savePath === config.savePath &&
            t.proxy === config.proxy,
    );
    if (matches.length > 1) throw new Error("NAS读回有多个精确候选，需要人工确认，不自动认领");
    return matches[0] ?? null;
}

export class NasRssClient {
    constructor(private credentials: NasRssCredentials) {}

    async list(): Promise<NasRssListing> {
        if (!this.credentials.readToken)
            throw new Error("未配置NAS合法只读Token；不会从现有配置获取凭据");
        return parseNasRssListing(
            await readNasJson(
                this.credentials.origin,
                "/api/v1/rss/list",
                { Authorization: this.credentials.readToken },
                {},
            ),
        );
    }

    async createDisabled(
        name: string,
        feedUrl: string,
        config: RssTemplateConfig,
        filter: CompiledRssFilter,
    ): Promise<void> {
        if (!this.credentials.sessionCookie)
            throw new Error("未配置NAS合法Web会话；Token资源不等同/do会话");
        const reply = record(
            await readNasJson(
                this.credentials.origin,
                "/do",
                { Cookie: this.credentials.sessionCookie },
                {
                    cmd: "update_userrss_task",
                    data: buildDisabledNasTask(name, feedUrl, config, filter),
                },
            ),
        );
        if (reply.code !== 0 && reply.code !== "0")
            throw new Error("NAS未确认创建结果；可能已产生任务，请先只读核对");
        // The actual ID is intentionally obtained from list/readback, not fabricated here.
    }
}
