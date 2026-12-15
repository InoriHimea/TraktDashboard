import { createController } from "../controller.mjs";

export const ORIGIN = "https://dash.example.test:8443";
// Syntactically valid dummy token; never a production pairing credential.
export const TOKEN = `rssx_${"A".repeat(43)}`;
export const UUID = "12345678-1234-4123-8123-123456789abc";
export const TEMPLATES = [
    { id: 1, name: "蜜柑 · 安全模板", source: "mikan" },
    { id: 2, name: "爱恋模板", source: "kisssub" },
];
export const FORM = {
    feedUrl: "https://mikanani.me/RSS/MyBangumi?token=private_feed_marker",
    templateId: "1",
    tmdbId: "12345",
    title: "测试作品",
    season: "1",
    alias: "",
    confirmSingleSeasonFeed: true,
    bindingConfirmed: true,
};

export function jsonResponse(data, status = 200, overrides = {}) {
    const response = new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json" },
    });
    for (const [key, value] of Object.entries(overrides))
        Object.defineProperty(response, key, { value });
    return response;
}

function storageArea() {
    const data = {};
    const accessLevels = [];
    return {
        data,
        accessLevels,
        async get(keys) {
            const names =
                keys === null || keys === undefined
                    ? Object.keys(data)
                    : typeof keys === "string"
                      ? [keys]
                      : keys;
            return structuredClone(
                Object.fromEntries(
                    names.filter((key) => Object.hasOwn(data, key)).map((key) => [key, data[key]]),
                ),
            );
        },
        async set(values) {
            Object.assign(data, structuredClone(values));
        },
        async remove(keys) {
            for (const key of typeof keys === "string" ? [keys] : keys) delete data[key];
        },
        async setAccessLevel(value) {
            accessLevels.push(value);
        },
    };
}

export function mockBrowser() {
    const calls = {
        query: [],
        scripts: [],
        openTabs: [],
        popup: [],
        badge: [],
        menu: [],
        permissionRequests: [],
        permissionRemovals: [],
    };
    const grants = new Set();
    const browser = {
        calls,
        grants,
        runtime: {
            id: "test-extension",
            getURL: (path) => `chrome-extension://test-extension/${path}`,
        },
        storage: { local: storageArea(), session: storageArea() },
        permissions: {
            async contains({ origins }) {
                return origins.every((origin) => grants.has(origin));
            },
            async request({ origins }) {
                calls.permissionRequests.push(origins);
                origins.forEach((origin) => grants.add(origin));
                return true;
            },
            async remove({ origins }) {
                calls.permissionRemovals.push(origins);
                origins.forEach((origin) => grants.delete(origin));
                return true;
            },
            async getAll() {
                return { origins: [...grants] };
            },
        },
        alarms: { async create() {} },
        action: {
            async setBadgeText(value) {
                calls.badge.push(value);
            },
            async openPopup(value) {
                calls.popup.push(value);
            },
        },
        tabs: {
            async query(value) {
                calls.query.push(value);
                return [{ id: 7, url: "https://mikanani.me/Home/Bangumi/42", windowId: 3 }];
            },
            async create(value) {
                calls.openTabs.push(value);
                return { id: 8 };
            },
        },
        scripting: {
            async executeScript(value) {
                calls.scripts.push(value);
                return [
                    {
                        frameId: 0,
                        result: {
                            pageUrl: "https://mikanani.me/Home/Bangumi/42",
                            links: [{ href: "/RSS/Bangumi?bangumiId=42", label: "RSS" }],
                        },
                    },
                ];
            },
        },
        contextMenus: {
            async removeAll() {
                calls.menu.length = 0;
            },
            create(value) {
                calls.menu.push(value);
                return value.id;
            },
        },
    };
    return browser;
}

export function harness(
    fetchImpl = async () => {
        throw new Error("Network is mocked, never accessed");
    },
    options = {},
) {
    const browser = options.browser ?? mockBrowser();
    let clock = 100000;
    let uuids = 0;
    const dependencies = {
        fetchImpl,
        now: () => clock,
        randomUUID: () => {
            uuids += 1;
            return UUID;
        },
        timeoutMs: 1000,
        ...options.dependencies,
    };
    const controller = createController(browser, dependencies);
    const sender = { id: browser.runtime.id, url: browser.runtime.getURL("popup.html") };
    return {
        browser,
        controller,
        sender,
        dependencies,
        send: (type, payload = {}) => controller.dispatch({ type, ...payload }, sender),
        setClock: (value) => {
            clock = value;
        },
        getUuidCount: () => uuids,
    };
}

export async function pair(h) {
    await h.browser.permissions.request({ origins: ["https://dash.example.test/*"] });
    const result = await h.send("SAVE_CONFIG", {
        origin: ORIGIN,
        token: TOKEN,
        allowLocalHttp: false,
    });
    if (!result.ok) throw new Error(result.error.message);
    return h.send("LOAD_TEMPLATES");
}
