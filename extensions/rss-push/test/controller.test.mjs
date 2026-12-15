import test from "node:test";
import assert from "node:assert/strict";
import { createController, CLEANUP_ALARM, KEYS, MENU_ID } from "../controller.mjs";
import { PENDING_TTL_MS, REQUEST_TTL_MS } from "../core/requests.mjs";
import { FORM, harness, jsonResponse, ORIGIN, pair, TEMPLATES, TOKEN, UUID } from "./helpers.mjs";

const success = (status = "draft") => ({
    data: {
        draftId: 42,
        status,
        remoteTaskId: status === "created-disabled" ? 7 : null,
        error: null,
    },
});
const templatesResponse = () => jsonResponse({ data: TEMPLATES });

function pushServer(onPush = async () => jsonResponse(success())) {
    return async (url, options) =>
        options.method === "GET" ? templatesResponse() : onPush(url, options);
}

test("仅信任本扩展 popup，页面、content script、外部扩展不能改配置或 POST", async () => {
    let fetches = 0;
    const h = harness(async () => {
        fetches += 1;
        return templatesResponse();
    });
    for (const sender of [
        undefined,
        { id: "other-extension", url: h.sender.url },
        { id: h.sender.id, url: "https://mikanani.me/" },
        { id: h.sender.id, url: `${h.sender.url}?page=1` },
    ]) {
        const result = await h.controller.dispatch(
            { type: "SAVE_CONFIG", origin: ORIGIN, token: TOKEN },
            sender,
        );
        assert.equal(result.error.code, "UNTRUSTED_SENDER");
    }
    const unknown = await h.send("FETCH", { url: "https://evil.test", path: "/steal" });
    assert.equal(unknown.error.code, "UNKNOWN_ACTION");
    assert.equal(fetches, 0);
    assert.deepEqual(h.browser.storage.local.data, {});
});

test("没有用户 origin 权限不可保存配对 / GET；state 不返回 token", async () => {
    const h = harness(pushServer());
    const rejected = await h.send("SAVE_CONFIG", { origin: ORIGIN, token: TOKEN });
    assert.equal(rejected.error.code, "NO_HOST_PERMISSION");
    assert.equal((await h.send("LOAD_TEMPLATES")).error.code, "NOT_PAIRED");
    assert.equal((await pair(h)).ok, true);
    const state = await h.send("GET_STATE");
    assert.equal(state.data.config.origin, ORIGIN);
    assert.equal(state.data.config.hasToken, true);
    assert.equal(JSON.stringify(state).includes(TOKEN), false);
    assert.equal(h.browser.storage.local.accessLevels[0].accessLevel, "TRUSTED_CONTEXTS");
    assert.equal(h.browser.storage.session.accessLevels[0].accessLevel, "TRUSTED_CONTEXTS");
});

test("切换 origin 不能沿用旧 token，且会撤回旧主机权限", async () => {
    const h = harness(pushServer());
    await pair(h);
    await h.browser.permissions.request({ origins: ["https://other.example.test/*"] });
    const noToken = await h.send("SAVE_CONFIG", { origin: "https://other.example.test" });
    assert.equal(noToken.error.code, "INVALID_TOKEN");
    assert.equal(h.browser.storage.local.data[KEYS.config].origin, ORIGIN);
    const changed = await h.send("SAVE_CONFIG", {
        origin: "https://other.example.test",
        token: `rssx_${"B".repeat(43)}`,
    });
    assert.equal(changed.ok, true);
    assert.deepEqual([...h.browser.grants], ["https://other.example.test/*"]);
    assert.equal(h.browser.storage.session.data[KEYS.templates], undefined);
});

test("RSS 发现只在用户明确 DISCOVER 消息时读取 active 当前页，永不查询所有 tabs", async () => {
    const h = harness(pushServer());
    await h.send("GET_STATE");
    await pair(h);
    assert.equal(h.browser.calls.query.length, 0);
    assert.equal(h.browser.calls.scripts.length, 0);
    const discovered = await h.send("DISCOVER_RSS");
    assert.equal(discovered.data.candidates[0].url, "https://mikanani.me/RSS/Bangumi?bangumiId=42");
    assert.deepEqual(h.browser.calls.query, [{ active: true, currentWindow: true }]);
    assert.deepEqual(h.browser.calls.scripts[0].target, { tabId: 7 });
    assert.equal(Object.hasOwn(h.browser.calls.scripts[0].target, "allFrames"), false);
    h.browser.tabs.query = async () => [{ id: 9, url: "https://evil.test/rss.xml" }];
    assert.equal((await h.send("DISCOVER_RSS")).error.code, "UNSUPPORTED_PAGE");
    assert.equal(h.browser.calls.scripts.length, 1);
});

test("右键只存临时 session pending，打开 popup 后消费删除；不 fetch provider / 收 cookie", async () => {
    let fetches = 0;
    const h = harness(async () => {
        fetches += 1;
        return templatesResponse();
    });
    await h.controller.onInstalled();
    assert.deepEqual(h.browser.calls.menu[0].contexts, ["link"]);
    await h.controller.onContextClick(
        { menuItemId: MENU_ID, linkUrl: FORM.feedUrl },
        { windowId: 3 },
    );
    assert.equal(h.browser.storage.session.data[KEYS.pending].url, FORM.feedUrl);
    assert.deepEqual(h.browser.calls.popup, [{ windowId: 3 }]);
    assert.deepEqual(h.browser.storage.local.data, {});
    assert.equal(h.browser.calls.query.length, 0);
    assert.equal(h.browser.calls.scripts.length, 0);
    assert.equal(fetches, 0);
    const state = await h.send("GET_STATE");
    assert.equal(state.data.pending.url, FORM.feedUrl);
    assert.equal(h.browser.storage.session.data[KEYS.pending], undefined);
    assert.equal((await h.send("GET_STATE")).data.pending, null);
});

test("右键不能接受普通网页 / 非受支持 URL；自动打开受限时仍可通过工具栏消费", async () => {
    const h = harness();
    for (const linkUrl of ["https://evil.test/rss.xml", "https://mikanani.me/Home/Bangumi/42"]) {
        await h.controller.onContextClick({ menuItemId: MENU_ID, linkUrl }, {});
        assert.equal(h.browser.storage.session.data[KEYS.pending], undefined);
        assert.ok(h.browser.storage.session.data[KEYS.notice]);
    }
    h.browser.action.openPopup = async () => {
        throw new Error("policy");
    };
    await h.controller.onContextClick({ menuItemId: MENU_ID, linkUrl: FORM.feedUrl }, {});
    assert.equal((await h.send("GET_STATE")).data.pending.url, FORM.feedUrl);
});

test("pending 在10分钟到期清理；retryable 的私有 body 在30分钟清理但保留阻挡", async () => {
    const h = harness(
        pushServer(async () => {
            throw new TypeError("network");
        }),
    );
    await pair(h);
    await h.controller.onContextClick({ menuItemId: MENU_ID, linkUrl: FORM.feedUrl }, {});
    h.setClock(100000 + PENDING_TTL_MS);
    await h.controller.onAlarm({ name: CLEANUP_ALARM });
    assert.equal(h.browser.storage.session.data[KEYS.pending], undefined);
    await h.send("LOAD_TEMPLATES"); // 10分钟同时使旧模板缓存过期，需要用户刷新。
    const pushed = await h.send("START_PUSH", { form: FORM });
    assert.equal(pushed.data.operation.status, "retryable");
    h.setClock(100000 + PENDING_TTL_MS + REQUEST_TTL_MS);
    await h.controller.onAlarm({ name: CLEANUP_ALARM });
    const operation = h.browser.storage.session.data[KEYS.operation];
    assert.equal(operation.status, "uncertain");
    assert.equal(operation.input, null);
    assert.equal(operation.requestId, UUID);
    assert.equal((await h.send("RETRY_PUSH")).error.code, "RETRY_BLOCKED");
    assert.equal((await h.send("START_PUSH", { form: FORM })).error.code, "EXISTING_REQUEST");
});

test("确认后恰好一次 POST；mode 默认draft；成功清理feed；打开 /rss 无私有 query", async () => {
    const posts = [];
    const h = harness(
        pushServer(async (url, options) => {
            posts.push({ url, options });
            return jsonResponse(success());
        }),
    );
    await pair(h);
    assert.equal(
        (await h.send("START_PUSH", { form: { ...FORM, confirmSingleSeasonFeed: false } })).ok,
        false,
    );
    assert.equal(posts.length, 0);
    const pushed = await h.send("START_PUSH", {
        form: { ...FORM, origin: "https://evil.test", endpoint: "/steal", enabled: true },
    });
    assert.equal(pushed.data.operation.status, "succeeded");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].url, `${ORIGIN}/rss-extension/push`);
    assert.equal(JSON.parse(posts[0].options.body).mode, "draft");
    assert.equal(Object.hasOwn(JSON.parse(posts[0].options.body), "enabled"), false);
    assert.equal(h.browser.storage.session.data[KEYS.operation].input, null);
    assert.equal(
        JSON.stringify(h.browser.storage.local.data).includes("private_feed_marker"),
        false,
    );
    await h.send("OPEN_DASH", { draftId: 42, feedUrl: FORM.feedUrl, origin: "https://evil.test" });
    assert.deepEqual(h.browser.calls.openTabs, [{ url: `${ORIGIN}/rss` }]);
    assert.equal((await h.send("START_PUSH", { form: FORM })).error.code, "EXISTING_REQUEST");
});

test("created-disabled 明确是禁用状态，不存在启用 action", async () => {
    const bodies = [];
    const h = harness(
        pushServer(async (url, options) => {
            bodies.push(JSON.parse(options.body));
            return jsonResponse(success("created-disabled"));
        }),
    );
    await pair(h);
    const pushed = await h.send("START_PUSH", { form: { ...FORM, mode: "create-disabled" } });
    assert.equal(pushed.data.operation.result.status, "created-disabled");
    assert.equal(bodies[0].mode, "create-disabled");
    assert.equal((await h.send("ENABLE_TASK", { id: 7 })).error.code, "UNKNOWN_ACTION");
    assert.equal(bodies.length, 1);
});

for (const status of ["retryable", "uncertain"]) {
    test(`同 origin 的 ${status} 未确认请求不能切换配对 token`, async () => {
        const h = harness(
            pushServer(async () =>
                status === "retryable"
                    ? Promise.reject(new TypeError("mock response lost"))
                    : jsonResponse(success("uncertain")),
            ),
        );
        await pair(h);
        await h.send("START_PUSH", { form: FORM });
        const request = structuredClone(h.browser.storage.session.data[KEYS.operation]);
        const changed = await h.send("SAVE_CONFIG", {
            origin: ORIGIN,
            token: `rssx_${"B".repeat(43)}`,
        });
        assert.equal(changed.ok, false);
        assert.equal(changed.error.code, "UNRESOLVED_REQUEST");
        assert.equal(h.browser.storage.local.data[KEYS.config].token, TOKEN);
        assert.deepEqual(h.browser.storage.session.data[KEYS.operation], request);
        assert.equal((await h.send("SAVE_CONFIG", { origin: ORIGIN, token: "" })).ok, true);
    });
}

test("发送中的原请求也不能在同 origin 切换配对 token", async () => {
    let release;
    let started;
    const ready = new Promise((resolve) => {
        started = resolve;
    });
    const h = harness(
        pushServer(() => {
            started();
            return new Promise((resolve) => {
                release = () => resolve(jsonResponse(success()));
            });
        }),
    );
    await pair(h);
    const sending = h.send("START_PUSH", { form: FORM });
    await ready;
    try {
        const changed = await h.send("SAVE_CONFIG", {
            origin: ORIGIN,
            token: `rssx_${"B".repeat(43)}`,
        });
        assert.equal(changed.ok, false);
        assert.equal(changed.error.code, "UNRESOLVED_REQUEST");
        assert.equal(h.browser.storage.local.data[KEYS.config].token, TOKEN);
    } finally {
        release();
        await sending;
    }
});

test("同 origin 不同路径 feed 不串单：新右键链接不能覆盖旧请求重试 body", async () => {
    const firstFeed = "https://mikanani.me/RSS/Bangumi/1?token=test-only-a";
    const nextFeed = "https://mikanani.me/RSS/Bangumi/2?token=test-only-b";
    const nextId = "23456789-1234-4234-8234-123456789abc";
    let ids = 0;
    const posts = [];
    const h = harness(
        pushServer(async (_url, options) => {
            posts.push({ body: options.body, authorization: options.headers.Authorization });
            if (posts.length === 1) throw new TypeError("mock response lost");
            return jsonResponse(success());
        }),
        { dependencies: { randomUUID: () => (ids++ === 0 ? UUID : nextId) } },
    );
    await pair(h);
    await h.send("START_PUSH", { form: { ...FORM, feedUrl: firstFeed } });
    await h.controller.onContextClick({ menuItemId: MENU_ID, linkUrl: nextFeed }, {});
    const state = (await h.send("GET_STATE")).data;
    assert.equal(state.pending.url, nextFeed);
    assert.equal(state.operation.input.feedUrl, firstFeed);
    assert.equal(
        (await h.send("START_PUSH", { form: { ...FORM, feedUrl: nextFeed } })).error.code,
        "EXISTING_REQUEST",
    );
    await h.send("RETRY_PUSH", { form: { ...FORM, feedUrl: nextFeed } });
    assert.equal(posts.length, 2);
    assert.equal(posts[0].body, posts[1].body);
    assert.equal(JSON.parse(posts[1].body).feedUrl, firstFeed);
    assert.equal(JSON.parse(posts[1].body).requestId, UUID);
    assert.equal(posts[1].authorization, `Bearer ${TOKEN}`);
    await h.send("CLEAR_OPERATION");
    await h.send("START_PUSH", { form: { ...FORM, feedUrl: nextFeed } });
    assert.equal(posts.length, 3);
    assert.equal(JSON.parse(posts[2].body).feedUrl, nextFeed);
    assert.equal(JSON.parse(posts[2].body).requestId, nextId);
    assert.equal(ids, 2);
});

test("网络错误人工重试保留 requestId / body；换 origin、无核对清除均被阻止", async () => {
    const posts = [];
    const h = harness(
        pushServer(async (url, options) => {
            posts.push({ url, body: options.body });
            if (posts.length === 1) throw new TypeError("Network failed with sensitive URL");
            return jsonResponse(success());
        }),
    );
    await pair(h);
    const first = await h.send("START_PUSH", { form: FORM });
    assert.equal(first.data.operation.status, "retryable");
    assert.equal(h.getUuidCount(), 1);
    assert.equal(posts.length, 1);
    assert.equal((await h.send("START_PUSH", { form: FORM })).error.code, "EXISTING_REQUEST");
    assert.equal(h.getUuidCount(), 1);
    assert.equal((await h.send("CLEAR_OPERATION")).error.code, "VERIFY_FIRST");
    assert.equal(
        (await h.send("SAVE_CONFIG", { origin: "https://other.example.test", token: "rssx_other" }))
            .error.code,
        "UNRESOLVED_REQUEST",
    );
    const retried = await h.send("RETRY_PUSH", {
        requestId: "ignored-new-id",
        form: { ...FORM, title: "不能覆盖" },
    });
    assert.equal(retried.data.operation.status, "succeeded");
    assert.equal(retried.data.operation.attempt, 2);
    assert.equal(h.getUuidCount(), 1);
    assert.equal(posts.length, 2);
    assert.equal(posts[0].body, posts[1].body);
    assert.equal(JSON.parse(posts[1].body).requestId, UUID);
});

test("uncertain 不自动 / 手动重发，必须明确核对后才能结束", async () => {
    let posts = 0;
    const h = harness(
        pushServer(async () => {
            posts += 1;
            return jsonResponse(success("uncertain"));
        }),
    );
    await pair(h);
    assert.equal((await h.send("START_PUSH", { form: FORM })).data.operation.status, "uncertain");
    assert.equal((await h.send("RETRY_PUSH")).error.code, "RETRY_BLOCKED");
    assert.equal(
        (await h.send("CLEAR_OPERATION", { acknowledged: false })).error.code,
        "VERIFY_FIRST",
    );
    assert.equal(posts, 1);
    assert.equal((await h.send("CLEAR_OPERATION", { acknowledged: true })).ok, true);
    assert.equal(h.browser.storage.session.data[KEYS.operation], undefined);
});

test("重开 popup / worker 重启后恢复未完成请求，继续使用原 ID，绝不自动 POST", async () => {
    const posts = [];
    const h = harness(
        pushServer(async (url, options) => {
            posts.push(options.body);
            throw new TypeError("network");
        }),
    );
    await pair(h);
    await h.send("START_PUSH", { form: FORM });
    const saved = h.browser.storage.session.data[KEYS.operation];
    saved.status = "sending"; // 模拟后台被浏览器中断，session 持续存在。
    const restarted = createController(h.browser, h.dependencies);
    const state = await restarted.dispatch({ type: "GET_STATE" }, h.sender);
    assert.equal(state.data.operation.status, "retryable");
    assert.equal(state.data.operation.requestId, UUID);
    assert.equal(posts.length, 1);
    await restarted.dispatch({ type: "RETRY_PUSH" }, h.sender);
    assert.equal(posts.length, 2);
    assert.equal(posts[0], posts[1]);
});

test("并发点击只产生一个 POST 和 UUID；发送中不能清除 / 更换 origin", async () => {
    let release;
    let started;
    const ready = new Promise((resolve) => {
        started = resolve;
    });
    const posts = [];
    const h = harness(
        pushServer((url, options) => {
            posts.push(options.body);
            started();
            return new Promise((resolve) => {
                release = () => resolve(jsonResponse(success()));
            });
        }),
    );
    await pair(h);
    const first = h.send("START_PUSH", { form: FORM });
    await ready;
    const second = await h.send("START_PUSH", { form: FORM });
    assert.equal(second.error.code, "EXISTING_REQUEST");
    assert.equal((await h.send("GET_STATE")).data.operation.status, "sending");
    assert.equal(
        (await h.send("CLEAR_OPERATION", { acknowledged: true })).error.code,
        "REQUEST_IN_FLIGHT",
    );
    assert.equal(h.getUuidCount(), 1);
    release();
    assert.equal((await first).data.operation.status, "succeeded");
    assert.equal(posts.length, 1);
});

test("已撤回的主机权限阻止 GET / POST；移除配对清理权限和存储", async () => {
    let fetches = 0;
    const h = harness(async (url, options) => {
        fetches += 1;
        return options.method === "GET" ? templatesResponse() : jsonResponse(success());
    });
    await pair(h);
    h.browser.grants.clear();
    assert.equal((await h.send("LOAD_TEMPLATES")).error.code, "NO_HOST_PERMISSION");
    assert.equal((await h.send("START_PUSH", { form: FORM })).error.code, "NO_HOST_PERMISSION");
    assert.equal(fetches, 1);
    await h.browser.permissions.request({ origins: ["https://dash.example.test/*"] });
    assert.equal((await h.send("CLEAR_CONFIG")).error.code, "CONFIRM_REQUIRED");
    assert.equal((await h.send("CLEAR_CONFIG", { confirmed: true })).ok, true);
    assert.deepEqual(h.browser.storage.local.data, {});
    assert.deepEqual(h.browser.storage.session.data, {});
    assert.equal(h.browser.grants.size, 0);
});
