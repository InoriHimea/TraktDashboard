import {
    InputError,
    permissionPattern,
    validateDashOrigin,
    validateFeedUrl,
    validateOpaqueToken,
} from "./core/urls.mjs";
import { buildPushInput } from "./core/rss.mjs";
import { KEYS } from "./controller.mjs";

const $ = (id) => document.getElementById(id);
let config = null;
let templates = [];
let operation = null;
let candidates = [];
let queuedPending = null;
let busy = false;

function feedback(message) {
    $("feedback").textContent = message;
    $("feedback").hidden = !message;
    $("error").hidden = true;
}

function showError(error) {
    $("error").textContent = error instanceof Error ? error.message : "操作未完成，未确认成功。";
    $("error").hidden = false;
    $("feedback").hidden = true;
}

async function send(type, payload = {}) {
    let response;
    try {
        response = await chrome.runtime.sendMessage({ type, ...payload });
    } catch {
        throw new Error(
            "无法联系扩展后台，未确认成功。请重新打开 popup 核对本次请求；不要直接生成新请求。",
        );
    }
    if (!response?.ok)
        throw new InputError(
            response?.error?.code ?? "EXTENSION_ERROR",
            response?.error?.message ?? "后台操作未完成，未确认成功。",
        );
    return response.data;
}

function lockUi() {
    $("push-fields").disabled = busy || Boolean(operation);
    for (const id of ["save-config", "clear-config", "retry", "reset-operation"])
        $(id).disabled = busy;
    if (operation?.status === "sending") $("reset-operation").disabled = true;
    if (["retryable", "uncertain"].includes(operation?.status) && !$("reset-ack").checked)
        $("reset-operation").disabled = true;
    $("push").disabled = !config?.hasToken || templates.length === 0;
}

function setBusy(value) {
    busy = value;
    lockUi();
}

function updateConfig() {
    $("pairing-status").textContent = config?.hasToken ? "配置已保存" : "尚未配对";
    $("configured-origin").hidden = !config;
    $("configured-origin").textContent = config ? config.origin : "";
    $("settings").open = !config;
    if (config) {
        $("dash-origin").value = config.origin;
        $("http-ack").checked = config.allowLocalHttp;
    }
    $("http-ack-row").hidden = !$("dash-origin").value.trim().toLowerCase().startsWith("http:");
    lockUi();
}

function resetConfirmations() {
    $("single-season").checked = false;
    $("binding-confirmed").checked = false;
}

function renderTemplates() {
    const selected = $("template").value;
    let source = null;
    try {
        source = validateFeedUrl($("feed-url").value).source;
    } catch {
        /* 未填写时先展示来源标签。 */
    }
    const available = templates.filter((item) => !source || item.source === source);
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = templates.length ? "请选择并核对模板" : "先获取模板";
    $("template").replaceChildren(placeholder);
    for (const template of available) {
        const option = document.createElement("option");
        option.value = String(template.id);
        option.textContent = `${template.name} · ${template.source === "mikan" ? "蜜柑" : "爱恋"}`;
        $("template").append(option);
    }
    if (available.some((item) => String(item.id) === selected)) $("template").value = selected;
    $("template-help").textContent =
        templates.length && !available.length
            ? "此 RSS 来源没有可用模板，请先在 Dash 配置。"
            : "模板需在 Dash 预先配置；只显示与该 feed 来源一致的模板。";
    lockUi();
}

function setFeed(value) {
    $("feed-url").value = value;
    resetConfirmations();
    renderTemplates();
}

function updateMode() {
    const create = $("mode").value === "create-disabled";
    $("disabled-warning").hidden = !create;
    $("push").textContent = create ? "确认并创建禁用任务" : "确认并保存草稿";
}

function readForm() {
    return {
        feedUrl: $("feed-url").value,
        templateId: $("template").value,
        tmdbId: $("tmdb-id").value,
        season: $("season").value,
        title: $("title").value,
        alias: $("alias").value,
        episodeStart: $("episode-start").value,
        episodeEnd: $("episode-end").value,
        confirmSingleSeasonFeed: $("single-season").checked,
        bindingConfirmed: $("binding-confirmed").checked,
        mode: $("mode").value,
    };
}

function restoreInput(input) {
    if (!input) return;
    $("feed-url").value = input.feedUrl;
    renderTemplates();
    $("template").value = String(input.templateId);
    $("tmdb-id").value = String(input.binding.tmdbId);
    $("title").value = input.binding.title;
    $("season").value = String(input.binding.season);
    $("alias").value = input.binding.aliases[0] ?? "";
    $("episode-start").value = input.binding.episodeStart ?? "";
    $("episode-end").value = input.binding.episodeEnd ?? "";
    $("single-season").checked = input.binding.confirmSingleSeasonFeed;
    $("binding-confirmed").checked = true;
    $("mode").value = input.mode;
    updateMode();
}

function renderOperation(next) {
    if (operation?.requestId !== next?.requestId || operation?.status !== next?.status)
        $("reset-ack").checked = false;
    operation = next;
    $("operation-panel").hidden = !operation;
    if (!operation) {
        lockUi();
        return;
    }
    $("operation-panel").dataset.status = operation.status;
    $("request-id").textContent = operation.requestId;
    $("draft-id").hidden = !operation.result?.draftId;
    $("draft-id").textContent = operation.result?.draftId
        ? `草稿 ID：${operation.result.draftId}`
        : "";
    let message;
    if (operation.status === "sending")
        message = "正在发送一次 POST，请等待。关闭 popup 不会生成新请求或取消此请求。";
    else if (operation.status === "retryable")
        message = operation.error || "未确认成功。只允许使用相同请求 ID 手动重试，不会自动重发。";
    else if (operation.status === "uncertain")
        message =
            operation.error ||
            `Dash 返回 ${operation.result?.status ?? "uncertain"}，并非成功。请在 Dash 核对；不会重发，也不会启用下载。`;
    else if (operation.status === "failed")
        message = operation.error || "Dash 返回 failed，未成功。请核对后修正配置。";
    else if (operation.result?.status === "created-disabled")
        message = "created-disabled：已创建禁用任务，未启用、未下载。请在 Dash 继续核对。";
    else
        message = `草稿已保存（${operation.result?.status ?? "draft"}），未启用下载。可在 Dash RSS 页面继续确认。`;
    $("operation-message").textContent = message;
    $("retry").hidden = operation.status !== "retryable";
    $("reset-ack-row").hidden = !["retryable", "uncertain"].includes(operation.status);
    $("reset-operation").textContent = ["retryable", "uncertain"].includes(operation.status)
        ? "已核对，结束本次请求"
        : "开始下一次推送";
    lockUi();
}

async function loadState() {
    const saved = await send("GET_STATE");
    config = saved.config;
    templates = saved.templates;
    updateConfig();
    renderTemplates();
    queuedPending = saved.pending;
    if (saved.operation?.input) restoreInput(saved.operation.input);
    else if (!saved.operation && queuedPending) {
        setFeed(queuedPending.url);
        queuedPending = null;
    }
    renderOperation(saved.operation);
    if (saved.notice) showError(new Error(saved.notice));
    else if (saved.pending)
        feedback(
            saved.operation
                ? "右键链接已临时读取；不会覆盖本次请求。核对并结束当前请求后可继续。"
                : "已读取右键链接。请核对模板与作品绑定，再明确确认推送。",
        );
}

$("config-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy) return;
    let requestedPattern;
    let saved = false;
    try {
        const origin = validateDashOrigin($("dash-origin").value, {
            allowLocalHttp: $("http-ack").checked,
        });
        const token = $("pairing-token").value.trim();
        if (token || origin !== config?.origin) validateOpaqueToken(token);
        if (
            operation &&
            ["sending", "retryable", "uncertain"].includes(operation.status) &&
            origin !== config?.origin
        ) {
            throw new Error("请先在 Dash 核对并结束本次请求，再更换 origin。");
        }
        requestedPattern = permissionPattern(origin);
        // 在 submit 用户手势中立即请求权限；不等待网络或后台消息，不申请所有主机。
        const permission = chrome.permissions.request({ origins: [requestedPattern] });
        setBusy(true);
        feedback("正在请求此 Dash 主机权限，请在浏览器中确认…");
        let granted;
        try {
            granted = await permission;
        } catch {
            throw new Error("无法请求此 Dash 主机权限，配对未完成。");
        }
        if (!granted) throw new Error("你没有授予此 Dash 主机权限，配对未保存。");
        const result = await send("SAVE_CONFIG", {
            origin,
            token,
            allowLocalHttp: $("http-ack").checked,
        });
        saved = true;
        config = result.config;
        $("pairing-token").value = "";
        templates = [];
        updateConfig();
        renderTemplates();
        resetConfirmations();
        feedback("配对已保存，正在获取此 Dash 的模板…");
        const loaded = await send("LOAD_TEMPLATES");
        templates = loaded.templates;
        renderTemplates();
        feedback(
            templates.length
                ? "配对与模板已就绪。请核对作品绑定；本扩展没有启用下载能力。"
                : "配对已保存，但 Dash 没有可用模板，请先在 Dash 配置。",
        );
    } catch (error) {
        if (
            !saved &&
            requestedPattern &&
            (!config || requestedPattern !== permissionPattern(config.origin))
        ) {
            try {
                await chrome.permissions.remove({ origins: [requestedPattern] });
            } catch {
                /* 未成功配对时不遗留新权限。 */
            }
        }
        showError(error);
    } finally {
        setBusy(false);
    }
});

$("dash-origin").addEventListener("input", () => {
    $("http-ack-row").hidden = !$("dash-origin").value.trim().toLowerCase().startsWith("http:");
    $("http-ack").checked = false;
});

$("load-templates").addEventListener("click", async () => {
    if (busy) return;
    setBusy(true);
    resetConfirmations();
    try {
        const result = await send("LOAD_TEMPLATES");
        templates = result.templates;
        renderTemplates();
        feedback(templates.length ? "模板已获取，请重新核对绑定。" : "Dash 尚无可用模板。");
    } catch (error) {
        templates = [];
        renderTemplates();
        showError(error);
    } finally {
        setBusy(false);
    }
});

$("discover").addEventListener("click", async () => {
    if (busy) return;
    setBusy(true);
    try {
        const result = await send("DISCOVER_RSS");
        candidates = result.candidates;
        $("candidates").replaceChildren();
        candidates.forEach((candidate, index) => {
            const option = document.createElement("option");
            option.value = String(index);
            option.textContent = candidate.label;
            $("candidates").append(option);
        });
        $("candidate-row").hidden = !candidates.length;
        if (candidates.length) {
            setFeed(candidates[0].url);
            feedback(`发现 ${candidates.length} 个明确 RSS 链接，请选择并核对。`);
        } else feedback("当前页没有明确的 RSS 链接。扩展不会猜测订阅地址，请手工粘贴。");
    } catch (error) {
        showError(error);
    } finally {
        setBusy(false);
    }
});

$("candidates").addEventListener("change", () => {
    const candidate = candidates[Number($("candidates").value)];
    if (candidate) setFeed(candidate.url);
});
$("clear-feed").addEventListener("click", () => {
    candidates = [];
    queuedPending = null;
    $("candidates").replaceChildren();
    $("candidate-row").hidden = true;
    setFeed("");
});
$("feed-url").addEventListener("input", renderTemplates);
$("push-form").addEventListener("input", (event) => {
    if (["single-season", "binding-confirmed"].includes(event.target.id)) return;
    resetConfirmations();
    if (event.target.id === "title") $("alias").placeholder = $("title").value || "默认使用作品名";
    if (event.target.id === "mode") updateMode();
});

$("push-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy || operation) return;
    try {
        const form = readForm();
        // 仅本地预校验；实际 requestId 只在后台创建一次，绝不在重试中生成。
        buildPushInput(form, templates, "00000000-0000-4000-8000-000000000000");
        setBusy(true);
        feedback("正在提交一次推送…");
        const result = await send("START_PUSH", { form });
        $("feedback").hidden = true;
        renderOperation(result.operation);
    } catch (error) {
        showError(error);
        try {
            await loadState();
        } catch {
            /* 未确认成功时不发第二次 POST。 */
        }
    } finally {
        setBusy(false);
    }
});

$("retry").addEventListener("click", async () => {
    if (busy || operation?.status !== "retryable") return;
    setBusy(true);
    try {
        const result = await send("RETRY_PUSH");
        renderOperation(result.operation);
        $("error").hidden = true;
    } catch (error) {
        showError(error);
    } finally {
        setBusy(false);
    }
});

$("open-dash").addEventListener("click", async () => {
    try {
        await send("OPEN_DASH");
    } catch (error) {
        showError(error);
    }
});
$("reset-ack").addEventListener("change", lockUi);
$("reset-operation").addEventListener("click", async () => {
    if (busy) return;
    setBusy(true);
    try {
        await send("CLEAR_OPERATION", { acknowledged: $("reset-ack").checked });
        renderOperation(null);
        $("push-form").reset();
        resetConfirmations();
        updateMode();
        candidates = [];
        $("candidate-row").hidden = true;
        setFeed(queuedPending?.url ?? "");
        queuedPending = null;
        feedback("已结束本次请求。下一次推送仍需重新确认单季与作品绑定。");
    } catch (error) {
        showError(error);
    } finally {
        setBusy(false);
    }
});

$("clear-config").addEventListener("click", async () => {
    if (busy) return;
    setBusy(true);
    try {
        await send("CLEAR_CONFIG", { confirmed: $("unpair-confirm").checked });
        config = null;
        templates = [];
        candidates = [];
        queuedPending = null;
        $("config-form").reset();
        $("push-form").reset();
        $("candidate-row").hidden = true;
        renderOperation(null);
        renderTemplates();
        updateConfig();
        updateMode();
        feedback("已移除本地配对与权限。若要撤销 token，请在 Dash 操作。");
    } catch (error) {
        showError(error);
    } finally {
        setBusy(false);
    }
});

chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "session" && Object.hasOwn(changes, KEYS.operation))
        renderOperation(changes[KEYS.operation].newValue ?? null);
});

updateMode();
loadState().catch(showError);
