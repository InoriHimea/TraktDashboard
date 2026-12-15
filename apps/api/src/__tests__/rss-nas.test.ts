import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RssTemplateConfig } from "@trakt-dashboard/types";
import {
    buildDisabledNasTask,
    findExactCreatedTask,
    NasRssClient,
    parseNasRssListing,
} from "../services/rss-nas.js";
import {
    fetchRssTitles,
    redactFeedUrl,
    validateFeedUrl,
    validateNasOrigin,
} from "../services/rss-http.js";

const dns = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: dns.lookup }));
const config: RssTemplateConfig = {
    parserId: 1,
    filterGroupId: 2,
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
const filter = { include: "(?is)^Test.*S02.*$", exclude: "(?is)S01" };
const task = () => ({
    id: 20,
    name: "Dash#1",
    address: ["https://mikanani.me/RSS/Bangumi?bangumiId=42"],
    parser: [1],
    interval: 30,
    uses: "D",
    state: false,
    include: filter.include,
    exclude: filter.exclude,
    filter: 2,
    save_path: "/downloads",
    download_setting: null,
    proxy: false,
});
const listing = (tasks: unknown[] = [task()]) => ({
    code: 0,
    success: false,
    data: { tasks, parsers: [{ id: 1, name: "XML" }] },
});
const fetchMock = vi.fn();
beforeEach(() => {
    vi.stubEnv("RSS_NAS_ALLOWED_ORIGINS", "https://nas.example.test");
    vi.stubEnv("RSS_FEED_ALLOWED_ORIGINS", "https://rss.example.test");
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
    dns.lookup.mockReset().mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
});
afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

describe("NASTool 3.4.1 guarded contract", () => {
    it("accepts the known false-success list only with validated tasks and parsers", () => {
        const value = parseNasRssListing(listing());
        expect(value.tasks[0]).toMatchObject({
            id: 20,
            enabled: false,
            addresses: ["https://mikanani.me/RSS/Bangumi?bangumiId=42"],
            parsers: [1],
        });
    });
    it.each([
        { success: false },
        { tasks: null, parsers: [] },
        { tasks: [], parsers: null },
        listing([{ ...task(), id: 0 }]),
        listing([{ ...task(), parser: [1, 2] }]),
    ])("rejects failures and unsafe identity/list shapes: %j", (value) => {
        expect(() => parseNasRssListing(value)).toThrow();
    });
    it("does not claim a task with an omitted state is disabled", () => {
        expect(
            parseNasRssListing(listing([{ ...task(), state: undefined }])).tasks[0].enabled,
        ).toBeNull();
    });
    it("builds only a new disabled download task, with no inherited old ID or TV season field", () => {
        const body = buildDisabledNasTask(
            "Dash#1",
            "https://mikanani.me/RSS/Bangumi?bangumiId=42",
            config,
            filter,
        );
        expect(body).toMatchObject({
            uses: "D",
            state: "N",
            address_parser: { parser_1: "1" },
            include: filter.include,
            rule: "2",
        });
        expect(body).not.toHaveProperty("id");
        expect(body).not.toHaveProperty("season");
    });
    it("reads v1 with the exact Token header and never forwards the web Cookie", async () => {
        fetchMock.mockResolvedValue(new Response(JSON.stringify(listing()), { status: 200 }));
        await new NasRssClient({
            origin: "https://nas.example.test",
            readToken: "read-token",
            sessionCookie: "session=secret",
        }).list();
        const [, init] = fetchMock.mock.calls[0];
        expect(init.headers.Authorization).toBe("read-token");
        expect(init.headers.Cookie).toBeUndefined();
        expect(init.redirect).toBe("error");
    });
    it("uses the separate session cmd/data creation contract and does not fabricate an ID", async () => {
        fetchMock.mockResolvedValue(new Response('{"code":0}', { status: 200 }));
        await expect(
            new NasRssClient({
                origin: "https://nas.example.test",
                readToken: "read-token",
                sessionCookie: "session=secret",
            }).createDisabled(
                "Dash#1",
                "https://mikanani.me/RSS/Bangumi?bangumiId=42",
                config,
                filter,
            ),
        ).resolves.toBeUndefined();
        const [, init] = fetchMock.mock.calls[0];
        const body = JSON.parse(init.body);
        expect(body.cmd).toBe("update_userrss_task");
        expect(body.data.state).toBe("N");
        expect(init.headers.Cookie).toBe("session=secret");
        expect(init.headers.Authorization).toBeUndefined();
    });
    it("does not request NAS if required credential mechanism is missing", async () => {
        const client = new NasRssClient({
            origin: "https://nas.example.test",
            readToken: null,
            sessionCookie: null,
        });
        await expect(client.list()).rejects.toThrow("Token");
        await expect(
            client.createDisabled(
                "Dash#1",
                "https://mikanani.me/RSS/Bangumi?bangumiId=42",
                config,
                filter,
            ),
        ).rejects.toThrow("会话");
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it.each(["proxy", "download_setting", "filter", "save_path"])(
        "does not invent defaults for an omitted readback field: %s",
        (field) => {
            const raw: Record<string, unknown> = { ...task(), filter: null, save_path: "" };
            delete raw[field];
            const rows = parseNasRssListing(listing([raw])).tasks;
            expect(
                findExactCreatedTask(
                    rows,
                    "Dash#1",
                    rows[0].addresses[0],
                    { ...config, filterGroupId: null, savePath: "" },
                    filter,
                ),
            ).toBeNull();
        },
    );
    it("requires a unique full-config disabled readback rather than a matching name", () => {
        const rows = parseNasRssListing(listing()).tasks;
        expect(findExactCreatedTask(rows, "Dash#1", rows[0].addresses[0], config, filter)?.id).toBe(
            20,
        );
        expect(
            findExactCreatedTask(
                [{ ...rows[0], enabled: true }],
                "Dash#1",
                rows[0].addresses[0],
                config,
                filter,
            ),
        ).toBeNull();
        expect(
            findExactCreatedTask(
                [{ ...rows[0], include: "" }],
                "Dash#1",
                rows[0].addresses[0],
                config,
                filter,
            ),
        ).toBeNull();
        expect(() =>
            findExactCreatedTask(
                [...rows, { ...rows[0], id: 21 }],
                "Dash#1",
                rows[0].addresses[0],
                config,
                filter,
            ),
        ).toThrow("多个");
    });
});

describe("RSS URL, response and XML boundaries", () => {
    it.each([
        "https://evil.test/RSS",
        "https://mikanani.me.evil.test/RSS",
        "file:///RSS",
        "https://user:password@mikanani.me/RSS",
        "https://mikanani.me/Download/1",
        "http://mikanani.me/RSS?token=secret",
    ])("rejects an unsafe feed: %s", (value) => {
        expect(() => validateFeedUrl(value, "mikan")).toThrow();
    });
    it("requires an operator-approved fixed NAS origin", () => {
        expect(validateNasOrigin("https://nas.example.test")).toBe("https://nas.example.test");
        expect(() => validateNasOrigin("https://nas.example.test/other")).toThrow();
        expect(() => validateNasOrigin("https://other.test")).toThrow();
    });
    it("redacts all query values from draft display", () => {
        expect(redactFeedUrl("https://mikanani.me/RSS?token=secret&bangumiId=42")).not.toContain(
            "secret",
        );
        expect(redactFeedUrl("https://mikanani.me/RSS?token=secret&bangumiId=42")).not.toContain(
            "=42",
        );
    });
    it("parses RSS/CDATA titles without retrieving any torrent links", async () => {
        fetchMock.mockResolvedValue(
            new Response(
                '<rss><channel><item><title><![CDATA[Test Show S02E01]]></title><enclosure url="https://download.invalid/file"/></item></channel></rss>',
            ),
        );
        expect(await fetchRssTitles("https://rss.example.test/rss", "mikan")).toEqual([
            "Test Show S02E01",
        ]);
        expect(fetchMock).toHaveBeenCalledOnce();
    });
    it.each([
        '<!DOCTYPE rss [<!ENTITY x "x">]><rss/>',
        "<html>login</html>",
        "<rss><channel/></rss>",
    ])("rejects DTD, non-feed and empty results", async (body) => {
        fetchMock.mockResolvedValue(new Response(body));
        await expect(fetchRssTitles("https://rss.example.test/rss", "mikan")).rejects.toThrow();
    });
    it("never follows a cross-origin feed redirect", async () => {
        fetchMock.mockResolvedValue(
            new Response(null, { status: 302, headers: { location: "http://127.0.0.1/RSS" } }),
        );
        await expect(
            fetchRssTitles("https://rss.example.test/rss?token=secret", "mikan"),
        ).rejects.toThrow();
        expect(fetchMock).toHaveBeenCalledOnce();
    });
    it("blocks a trusted public hostname resolving into an internal address", async () => {
        dns.lookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
        await expect(
            fetchRssTitles("https://mikanani.me/RSS/Bangumi?bangumiId=42", "mikan"),
        ).rejects.toThrow("非公开");
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it("bounds source response length before parsing", async () => {
        fetchMock.mockResolvedValue(
            new Response("x", { headers: { "content-length": "9999999" } }),
        );
        await expect(fetchRssTitles("https://rss.example.test/rss", "mikan")).rejects.toThrow(
            "过大",
        );
    });
});
