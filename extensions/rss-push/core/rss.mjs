import {
    InputError,
    hasAsciiControlCharacters,
    isExplicitRssPath,
    sourceForUrl,
    validateFeedUrl,
} from "./urls.mjs";

const RSS_TYPES = new Set(["application/rss+xml", "application/atom+xml", "application/rdf+xml"]);

// 纯函数：页面提供的文字和地址均不可信，不猜测订阅路径，不跨 RSS 来源。
export function discoverRssLinks(pageUrl, links) {
    const pageSource = sourceForUrl(pageUrl);
    if (!pageSource) {
        throw new InputError(
            "UNSUPPORTED_PAGE",
            "当前页不属于受支持的 RSS 站点；请手工粘贴明确的 RSS 地址。",
        );
    }
    const found = new Map();
    for (const link of Array.isArray(links) ? links.slice(0, 100) : []) {
        if (!link || typeof link.href !== "string" || link.href.length > 8192) continue;
        try {
            const url = new URL(link.href, pageUrl);
            const rel = String(link.rel ?? "")
                .toLowerCase()
                .split(/\s+/u);
            const type = String(link.type ?? "")
                .toLowerCase()
                .split(";")[0]
                .trim();
            const explicit =
                (rel.includes("alternate") && RSS_TYPES.has(type)) ||
                isExplicitRssPath(url.pathname);
            if (!explicit) continue;
            const feed = validateFeedUrl(url.href);
            if (feed.source !== pageSource) continue;
            const label =
                typeof link.label === "string"
                    ? Array.from(link.label)
                          .filter((char) => !hasAsciiControlCharacters(char))
                          .join("")
                          .trim()
                          .slice(0, 100)
                    : "";
            found.set(feed.url, {
                url: feed.url,
                source: feed.source,
                // 不把可能含私有 token 的 query 放进候选标签。
                label: label || `${url.hostname}${url.pathname}`,
            });
            if (found.size >= 40) break;
        } catch {
            // 一条恶意或非订阅链接不影响其他明确的 RSS 链接。
        }
    }
    return [...found.values()];
}

// executeScript 的函数必须自包含。仅读 location 和明确 RSS 链接属性；不读 cookie、页面正文或表单。
export function collectExplicitRssInPage() {
    const links = [];
    const nodes = document.querySelectorAll('link[rel~="alternate"][href], a[href]');
    for (const node of nodes) {
        if (links.length >= 80) break;
        const href = node.getAttribute("href");
        if (!href || href.length > 8192) continue;
        try {
            const url = new URL(href, location.href);
            const rel = String(node.getAttribute("rel") ?? "")
                .toLowerCase()
                .split(/\s+/u);
            const type = String(node.getAttribute("type") ?? "")
                .toLowerCase()
                .split(";")[0]
                .trim();
            const typed =
                rel.includes("alternate") &&
                ["application/rss+xml", "application/atom+xml", "application/rdf+xml"].includes(
                    type,
                );
            const pathIsRss =
                /(?:^|\/)(?:rss|feed)(?:\/|[._-]|$)/iu.test(url.pathname) ||
                /\.(?:rss|atom)$/iu.test(url.pathname);
            if (!typed && !pathIsRss) continue;
            links.push({
                href: url.href,
                rel: rel.join(" "),
                type,
                label: node.getAttribute("title")?.slice(0, 100) ?? "",
            });
        } catch {
            // 忽略不能解析的单个链接。
        }
    }
    return { pageUrl: location.href, links };
}

function integer(value, label, minimum = 1, optional = false) {
    if (optional && (value === "" || value === undefined || value === null)) return undefined;
    if (
        (typeof value !== "number" && typeof value !== "string") ||
        !/^\d+$/u.test(String(value).trim())
    ) {
        throw new InputError(
            "INVALID_BINDING",
            `${label}必须是${minimum === 0 ? "非负" : "正"}整数。`,
        );
    }
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < minimum) {
        throw new InputError(
            "INVALID_BINDING",
            `${label}必须是${minimum === 0 ? "非负" : "正"}整数。`,
        );
    }
    return number;
}

function text(value, label, max = 120) {
    if (
        typeof value !== "string" ||
        !value.trim() ||
        value.trim().length > max ||
        hasAsciiControlCharacters(value)
    ) {
        throw new InputError("INVALID_BINDING", `${label}须为 1–${max} 字，不包含控制字符。`);
    }
    return value.trim();
}

export function parseTemplates(envelope) {
    if (!envelope || !Array.isArray(envelope.data) || envelope.data.length > 1000) {
        throw new InputError("INVALID_RESPONSE", "模板响应格式不正确，未加载模板。");
    }
    const ids = new Set();
    return envelope.data.map((item) => {
        if (!item || !["mikan", "kisssub"].includes(item.source)) {
            throw new InputError("INVALID_RESPONSE", "模板响应包含未知来源，未加载模板。");
        }
        const id = integer(item.id, "模板 ID");
        if (ids.has(id))
            throw new InputError("INVALID_RESPONSE", "模板响应包含重复 ID，未加载模板。");
        ids.add(id);
        return { id, name: text(item.name, "模板名称", 80), source: item.source };
    });
}

// 与 packages/types/src/rss.ts 的 RssPushInput 对齐；不接受 origin、路径或下载启用参数。
export function buildPushInput(form, templates, requestId) {
    if (!form || form.confirmSingleSeasonFeed !== true) {
        throw new InputError(
            "SINGLE_SEASON_REQUIRED",
            "请明确确认该 feed 只包含这一季，不是跨季或合集订阅。",
        );
    }
    if (form.bindingConfirmed !== true) {
        throw new InputError(
            "BINDING_CONFIRMATION_REQUIRED",
            "请核对并确认模板、TMDB ID、作品名、季号和别名绑定。",
        );
    }
    const feed = validateFeedUrl(form.feedUrl);
    const templateId = integer(form.templateId, "模板 ID");
    const template = templates.find((item) => item.id === templateId);
    if (!template || template.source !== feed.source) {
        throw new InputError("TEMPLATE_MISMATCH", "请选择与此 RSS 来源一致的已加载模板。");
    }
    const title = text(form.title, "作品名");
    const alias = text(
        form.alias === undefined || String(form.alias).trim() === "" ? title : form.alias,
        "别名",
        80,
    );
    const season = integer(form.season, "季号");
    if (season > 99)
        throw new InputError("INVALID_BINDING", "M1 季号仅支持 1–99；特别篇 0 暂不支持自动编排。");
    const binding = {
        tmdbId: integer(form.tmdbId, "TMDB ID"),
        season,
        title,
        aliases: [alias],
        confirmSingleSeasonFeed: true,
    };
    const start = integer(form.episodeStart, "起始集数", 1, true);
    const end = integer(form.episodeEnd, "结束集数", 1, true);
    if (
        (start === undefined) !== (end === undefined) ||
        (start !== undefined && (start > 9999 || end > 9999 || end < start || end - start >= 200))
    ) {
        throw new InputError(
            "INVALID_EPISODE_RANGE",
            "集数范围须完整填写起止（1–9999）、递增且最多 200 集；也可同时留空。",
        );
    }
    if (start !== undefined) binding.episodeStart = start;
    if (end !== undefined) binding.episodeEnd = end;
    const mode = form.mode ?? "draft";
    if (!["draft", "create-disabled"].includes(mode)) {
        throw new InputError("INVALID_MODE", "只能保存草稿或创建禁用任务，不能启用下载。");
    }
    if (
        typeof requestId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(requestId)
    ) {
        throw new InputError("INVALID_REQUEST_ID", "无法生成有效的请求 ID；本次未发送。");
    }
    return { requestId, feedUrl: feed.url, templateId, binding, mode };
}
