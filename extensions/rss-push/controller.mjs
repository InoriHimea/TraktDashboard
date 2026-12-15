import {
    InputError,
    isExplicitRssPath,
    permissionPattern,
    sourceForUrl,
    validateDashOrigin,
    validateFeedUrl,
    validateOpaqueToken,
} from "./core/urls.mjs";
import {
    buildPushInput,
    collectExplicitRssInPage,
    discoverRssLinks,
    parseTemplates,
} from "./core/rss.mjs";
import {
    createOperation,
    expireOperation,
    finishOperation,
    PENDING_TTL_MS,
    requestDash,
    RequestError,
    retryOperation,
    TEMPLATE_TTL_MS,
} from "./core/requests.mjs";

export const KEYS = Object.freeze({
    config: "rssPush.config",
    pending: "rssPush.pending",
    templates: "rssPush.templates",
    operation: "rssPush.operation",
    notice: "rssPush.notice",
});
export const MENU_ID = "rss-push-link";
export const CLEANUP_ALARM = "rss-push-cleanup";

export function createController(
    browser,
    {
        fetchImpl = globalThis.fetch,
        now = Date.now,
        randomUUID = () => crypto.randomUUID(),
        timeoutMs = 15000,
    } = {},
) {
    let queue = Promise.resolve();
    let privacyPromise;
    const activeAttempts = new Map();
    const serial = (work) => {
        const task = queue.then(work, work);
        queue = task.catch(() => {});
        return task;
    };
    const readSession = async (key) => (await browser.storage.session.get(key))[key];
    const getConfig = async () => (await browser.storage.local.get(KEYS.config))[KEYS.config];
    const publicConfig = (config) =>
        config
            ? {
                  origin: config.origin,
                  hasToken: Boolean(config.token),
                  allowLocalHttp: config.allowLocalHttp === true,
              }
            : null;
    const isUnresolved = (operation) =>
        operation && ["sending", "retryable", "uncertain"].includes(operation.status);

    async function ensurePrivacy() {
        privacyPromise ??= Promise.all([
            browser.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }),
            browser.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }),
        ]);
        await privacyPromise;
        await browser.alarms.create(CLEANUP_ALARM, { periodInMinutes: 1 });
    }

    async function configured() {
        const config = await getConfig();
        if (!config) throw new InputError("NOT_PAIRED", "请先配置 Dash origin 和受限配对 token。");
        const origin = validateDashOrigin(config.origin, { allowLocalHttp: config.allowLocalHttp });
        validateOpaqueToken(config.token);
        if (!(await browser.permissions.contains({ origins: [permissionPattern(origin)] }))) {
            throw new InputError(
                "NO_HOST_PERMISSION",
                "没有此 Dash 主机的权限。请点击保存配对，手动授予此站点权限。",
            );
        }
        return { ...config, origin };
    }

    async function cleanup() {
        const saved = await browser.storage.session.get([
            KEYS.pending,
            KEYS.notice,
            KEYS.templates,
            KEYS.operation,
        ]);
        const remove = [];
        for (const key of [KEYS.pending, KEYS.notice, KEYS.templates]) {
            if (saved[key] && now() >= saved[key].expiresAt) remove.push(key);
        }
        const previous = saved[KEYS.operation];
        const operation = expireOperation(previous, now());
        if (operation !== previous)
            await browser.storage.session.set({ [KEYS.operation]: operation });
        if (remove.length) await browser.storage.session.remove(remove);
        if (remove.includes(KEYS.pending) || remove.includes(KEYS.notice))
            await browser.action.setBadgeText({ text: "" });
    }

    async function state() {
        return serial(async () => {
            await cleanup();
            let operation = await readSession(KEYS.operation);
            if (operation?.status === "sending" && !activeAttempts.has(operation.requestId)) {
                operation = finishOperation(operation, {
                    error: new RequestError(
                        "INTERRUPTED",
                        "扩展后台曾中断，请求可能已到达 Dash。不会自动重发；手动重试保留原请求 ID。",
                        "retryable",
                    ),
                });
                await browser.storage.session.set({ [KEYS.operation]: operation });
            }
            const saved = await browser.storage.session.get([
                KEYS.pending,
                KEYS.notice,
                KEYS.templates,
            ]);
            const config = await getConfig();
            // 待推送 URL 被 popup 消费后立即删除；后续只存在于该 popup 的内存中。
            await browser.storage.session.remove([KEYS.pending, KEYS.notice]);
            await browser.action.setBadgeText({ text: "" });
            return {
                config: publicConfig(config),
                templates:
                    saved[KEYS.templates] && saved[KEYS.templates].origin === config?.origin
                        ? saved[KEYS.templates].items
                        : [],
                pending: saved[KEYS.pending] ?? null,
                notice: saved[KEYS.notice]?.message ?? null,
                operation: operation ?? null,
            };
        });
    }

    async function saveConfig(message) {
        return serial(async () => {
            const origin = validateDashOrigin(message.origin, {
                allowLocalHttp: message.allowLocalHttp,
            });
            const previous = await getConfig();
            const operation = await readSession(KEYS.operation);
            if (isUnresolved(operation) && previous?.origin !== origin) {
                throw new InputError(
                    "UNRESOLVED_REQUEST",
                    "有未确认的推送，不能更换 Dash origin。请先在 Dash 核对并结束该请求。",
                );
            }
            // 只允许同一 origin 保留旧 token；更换主机必须重新明确提供 token。
            const token = message.token
                ? validateOpaqueToken(message.token)
                : previous?.origin === origin
                  ? validateOpaqueToken(previous.token)
                  : validateOpaqueToken("");
            // An opaque replacement may belong to another user on the same origin.
            // Keep the original identity until the outstanding request is reconciled.
            if (isUnresolved(operation) && token !== previous?.token) {
                throw new InputError(
                    "UNRESOLVED_REQUEST",
                    "有未确认的推送，不能更换配对 token。请先在 Dash 核对并结束该请求。",
                );
            }
            const pattern = permissionPattern(origin);
            if (!(await browser.permissions.contains({ origins: [pattern] }))) {
                throw new InputError(
                    "NO_HOST_PERMISSION",
                    "请先由用户明确授予所配置 Dash 主机的权限。",
                );
            }
            const config = { origin, token, allowLocalHttp: message.allowLocalHttp === true };
            await browser.storage.local.set({ [KEYS.config]: config });
            await browser.storage.session.remove(KEYS.templates);
            if (previous?.origin !== origin && !isUnresolved(operation))
                await browser.storage.session.remove(KEYS.operation);
            const grants = await browser.permissions.getAll();
            const old = (grants.origins ?? []).filter((entry) => entry !== pattern);
            if (old.length) await browser.permissions.remove({ origins: old });
            return { config: publicConfig(config) };
        });
    }

    async function loadTemplates() {
        const config = await configured();
        const envelope = await requestDash(config, "templates", { fetchImpl, timeoutMs });
        const items = parseTemplates(envelope);
        return serial(async () => {
            const current = await getConfig();
            if (current?.origin !== config.origin || current.token !== config.token) {
                throw new InputError("PAIRING_CHANGED", "配对已改变，请重新获取模板。");
            }
            await browser.storage.session.set({
                [KEYS.templates]: {
                    origin: config.origin,
                    items,
                    expiresAt: now() + TEMPLATE_TTL_MS,
                },
            });
            return { templates: items };
        });
    }

    async function discover() {
        // 不申请 tabs 权限，也不枚举其他标签页；仅此用户点击时读取当前活动 tab。
        const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
        if (!Number.isInteger(tab?.id) || !sourceForUrl(tab.url)) {
            throw new InputError(
                "UNSUPPORTED_PAGE",
                "请在蜜柑或爱恋页面点击读取，或手工输入明确的 RSS URL。",
            );
        }
        const results = await browser.scripting.executeScript({
            target: { tabId: tab.id },
            func: collectExplicitRssInPage,
        });
        const page = results.find((entry) => entry.frameId === 0)?.result;
        if (!page || !sourceForUrl(page.pageUrl))
            throw new InputError("DISCOVERY_FAILED", "当前页已变化或无法读取，请重试或手工输入。");
        return { candidates: discoverRssLinks(page.pageUrl, page.links) };
    }

    async function executeAttempt(prepared) {
        const { operation, config, abortController } = prepared;
        let outcome;
        try {
            outcome = {
                result: await requestDash(config, "push", {
                    body: operation.input,
                    fetchImpl,
                    timeoutMs,
                    signal: abortController.signal,
                }),
            };
        } catch (error) {
            outcome = { error };
        }
        try {
            return await serial(async () => {
                const current = await readSession(KEYS.operation);
                if (
                    !current ||
                    current.requestId !== operation.requestId ||
                    current.attempt !== operation.attempt
                ) {
                    return { operation: current ?? null };
                }
                const finished = finishOperation(current, outcome);
                await browser.storage.session.set({ [KEYS.operation]: finished });
                return { operation: finished };
            });
        } finally {
            if (activeAttempts.get(operation.requestId) === abortController)
                activeAttempts.delete(operation.requestId);
        }
    }

    async function push(message, retry = false) {
        const prepared = await serial(async () => {
            await cleanup();
            const config = await configured();
            const current = await readSession(KEYS.operation);
            let operation;
            if (retry) {
                if (current?.origin !== config.origin)
                    throw new InputError(
                        "ORIGIN_MISMATCH",
                        "不能把旧请求重试到另一个 Dash origin。",
                    );
                operation = retryOperation(current, now());
            } else {
                if (current)
                    throw new InputError(
                        "EXISTING_REQUEST",
                        "已有推送结果或未确认请求，请先处理它；不会生成第二个请求 ID。",
                    );
                const cache = await readSession(KEYS.templates);
                if (!cache || cache.origin !== config.origin || cache.expiresAt <= now()) {
                    throw new InputError(
                        "TEMPLATES_EXPIRED",
                        "请先获取 / 刷新模板并重新确认绑定。",
                    );
                }
                const input = buildPushInput(message.form, cache.items, randomUUID());
                operation = createOperation(input, config.origin, now());
            }
            const abortController = new AbortController();
            activeAttempts.set(operation.requestId, abortController);
            try {
                // 先持久化唯一 requestId 和原始 body，再发 POST，popup 关闭也不会丢失重试 ID。
                await browser.storage.session.set({ [KEYS.operation]: operation });
            } catch (error) {
                activeAttempts.delete(operation.requestId);
                throw error;
            }
            return { operation, config, abortController };
        });
        return executeAttempt(prepared);
    }

    async function clearOperation(message) {
        return serial(async () => {
            const operation = await readSession(KEYS.operation);
            if (operation?.status === "sending")
                throw new InputError(
                    "REQUEST_IN_FLIGHT",
                    "请求发送中，请等结果；关闭 popup 不会取消本次请求。",
                );
            if (isUnresolved(operation) && message.acknowledged !== true) {
                throw new InputError(
                    "VERIFY_FIRST",
                    "请先在 Dash 核对未确认请求，再明确确认结束本次请求。",
                );
            }
            await browser.storage.session.remove(KEYS.operation);
            return {};
        });
    }

    async function clearConfig(message) {
        return serial(async () => {
            if (message.confirmed !== true)
                throw new InputError("CONFIRM_REQUIRED", "请明确确认移除配对。");
            const operation = await readSession(KEYS.operation);
            if (isUnresolved(operation))
                throw new InputError(
                    "UNRESOLVED_REQUEST",
                    "请先核对并结束未确认请求，再移除配对。",
                );
            await browser.storage.local.remove(KEYS.config);
            await browser.storage.session.remove(
                Object.values(KEYS).filter((key) => key !== KEYS.config),
            );
            const grants = await browser.permissions.getAll();
            if (grants.origins?.length)
                await browser.permissions.remove({ origins: grants.origins });
            await browser.action.setBadgeText({ text: "" });
            return {};
        });
    }

    async function dispatch(message, sender) {
        try {
            if (
                sender?.id !== browser.runtime.id ||
                sender.url !== browser.runtime.getURL("popup.html")
            ) {
                throw new InputError("UNTRUSTED_SENDER", "仅扩展自身的 popup 可以发起此操作。");
            }
            await ensurePrivacy();
            let data;
            switch (message?.type) {
                case "GET_STATE":
                    data = await state();
                    break;
                case "SAVE_CONFIG":
                    data = await saveConfig(message);
                    break;
                case "LOAD_TEMPLATES":
                    data = await loadTemplates();
                    break;
                case "DISCOVER_RSS":
                    data = await discover();
                    break;
                case "START_PUSH":
                    data = await push(message);
                    break;
                case "RETRY_PUSH":
                    data = await push(message, true);
                    break;
                case "CLEAR_OPERATION":
                    data = await clearOperation(message);
                    break;
                case "CLEAR_CONFIG":
                    data = await clearConfig(message);
                    break;
                case "OPEN_DASH": {
                    const config = await getConfig();
                    if (!config) throw new InputError("NOT_PAIRED", "请先配对 Dash。");
                    const origin = validateDashOrigin(config.origin, {
                        allowLocalHttp: config.allowLocalHttp,
                    });
                    await browser.tabs.create({ url: `${origin}/rss` });
                    data = {};
                    break;
                }
                default:
                    throw new InputError("UNKNOWN_ACTION", "不支持此操作。");
            }
            return { ok: true, data };
        } catch (error) {
            // 不记录原始异常、URL、token 或 provider 内容。
            return {
                ok: false,
                error: {
                    code:
                        error instanceof InputError || error instanceof RequestError
                            ? error.code
                            : "EXTENSION_ERROR",
                    message:
                        error instanceof InputError || error instanceof RequestError
                            ? error.message
                            : "扩展操作未完成，未确认成功。请重新打开 popup 核对请求状态。",
                },
            };
        }
    }

    async function onContextClick(info, tab) {
        if (info.menuItemId !== MENU_ID) return;
        await ensurePrivacy();
        try {
            const feed = validateFeedUrl(info.linkUrl);
            if (!isExplicitRssPath(new URL(feed.url).pathname))
                throw new InputError("NOT_EXPLICIT_RSS", "不是明确 RSS 链接。");
            await browser.storage.session.set({
                [KEYS.pending]: { ...feed, expiresAt: now() + PENDING_TTL_MS },
            });
            await browser.storage.session.remove(KEYS.notice);
            await browser.action.setBadgeText({ text: "1" });
        } catch {
            await browser.storage.session.remove(KEYS.pending);
            await browser.storage.session.set({
                [KEYS.notice]: {
                    message: "右键链接不是受支持的 RSS 地址，请手工填写明确的订阅 URL。",
                    expiresAt: now() + PENDING_TTL_MS,
                },
            });
            await browser.action.setBadgeText({ text: "!" });
        }
        try {
            await browser.action.openPopup(
                Number.isInteger(tab?.windowId) ? { windowId: tab.windowId } : {},
            );
        } catch {
            // 浏览器策略不允许自动展开时保留 session 待处理项，用户可点击工具栏图标。
        }
    }

    async function onInstalled() {
        await ensurePrivacy();
        await browser.contextMenus.removeAll();
        browser.contextMenus.create({
            id: MENU_ID,
            title: "推送此 RSS 到 TraktDash…",
            contexts: ["link"],
            targetUrlPatterns: [
                "*://mikanani.me/*",
                "*://www.mikanani.me/*",
                "*://mikanime.tv/*",
                "*://www.mikanime.tv/*",
                "*://kisssub.org/*",
                "*://www.kisssub.org/*",
            ],
        });
        await cleanup();
    }

    return {
        dispatch,
        onContextClick,
        onInstalled,
        onStartup: async () => {
            await ensurePrivacy();
            await cleanup();
        },
        onAlarm: async (alarm) => {
            if (alarm.name === CLEANUP_ALARM) await serial(cleanup);
        },
    };
}
