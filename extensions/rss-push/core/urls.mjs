export class InputError extends Error {
    constructor(code, message) {
        super(message);
        this.name = "InputError";
        this.code = code;
    }
}

export function hasAsciiControlCharacters(value) {
    for (const character of value) {
        const code = character.charCodeAt(0);
        if (code <= 0x1f || code === 0x7f) return true;
    }
    return false;
}

function absoluteUrl(value, label) {
    if (
        typeof value !== "string" ||
        !value.trim() ||
        value.length > 8192 ||
        hasAsciiControlCharacters(value)
    ) {
        throw new InputError("INVALID_URL", `${label}必须是完整 URL。`);
    }
    const text = value.trim();
    if (!/^https?:\/\//iu.test(text) || /[ \\]/u.test(text)) {
        throw new InputError("INVALID_URL", `${label}不能包含空白、控制字符或反斜线。`);
    }
    try {
        const url = new URL(text);
        if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
            throw new Error("unsupported");
        }
        return url;
    } catch {
        throw new InputError("INVALID_URL", `${label}仅支持无账号密码的 HTTP(S) URL。`);
    }
}

// 不依赖 DNS 判断私网：任意公网域名不能仅靠“这是 LAN”复选框获准使用 HTTP。
export function isPrivateHttpHost(hostname) {
    const host = hostname.toLowerCase().replace(/^\[|\]$/gu, "");
    if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
    if (/^f[cd][0-9a-f]{2}:/u.test(host) || /^fe[89ab][0-9a-f]:/u.test(host)) return true;
    const parts = host.split(".");
    if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/u.test(part))) return false;
    const [a, b, c, d] = parts.map(Number);
    if ([a, b, c, d].some((part) => part > 255)) return false;
    return (
        a === 127 ||
        a === 10 ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 169 && b === 254)
    );
}

export function validateDashOrigin(value, { allowLocalHttp = false } = {}) {
    const url = absoluteUrl(value, "Dash origin");
    if (url.pathname !== "/" || url.search || url.hash) {
        throw new InputError(
            "ORIGIN_ONLY",
            "只填写 Dash origin（协议、主机及可选端口），不要附带路径、查询或片段。",
        );
    }
    if (url.protocol === "http:") {
        if (!isPrivateHttpHost(url.hostname)) {
            throw new InputError(
                "PUBLIC_HTTP",
                "拒绝公网 HTTP。请使用 HTTPS；局域网 HTTP 请填写私网或 loopback IP。",
            );
        }
        if (allowLocalHttp !== true) {
            throw new InputError(
                "HTTP_CONFIRMATION",
                "使用局域网 / loopback HTTP 前，请明确确认明文传输风险。",
            );
        }
    }
    return url.origin;
}

export function permissionPattern(origin) {
    const url = new URL(origin);
    // Chromium 主机权限不能隔离端口。只申请此主机；真正的 fetch 仍严格核对完整 origin。
    return `${url.protocol}//${url.hostname}/*`;
}

export function dashEndpoint(origin, action) {
    const paths = { templates: "/rss-extension/templates", push: "/rss-extension/push" };
    if (!Object.hasOwn(paths, action)) {
        throw new InputError("FORBIDDEN_ENDPOINT", "扩展只能访问模板和 RSS 推送接口。");
    }
    const canonical = validateDashOrigin(origin, { allowLocalHttp: true });
    return `${canonical}${paths[action]}`;
}

export function validateOpaqueToken(value) {
    if (typeof value !== "string" || !/^rssx_[A-Za-z0-9_-]{43}$/u.test(value.trim())) {
        throw new InputError(
            "INVALID_TOKEN",
            "请输入 Dash 签发的 rssx_ 受限配对 token，不要输入 NAS 密码或普通登录 token。",
        );
    }
    return value.trim();
}

const SOURCE_HOSTS = new Map([
    ["mikanani.me", "mikan"],
    ["www.mikanani.me", "mikan"],
    ["mikanime.tv", "mikan"],
    ["www.mikanime.tv", "mikan"],
    ["kisssub.org", "kisssub"],
    ["www.kisssub.org", "kisssub"],
]);

export function sourceForUrl(value) {
    try {
        const url = absoluteUrl(value, "RSS 地址");
        if (url.port) return null;
        return SOURCE_HOSTS.get(url.hostname.toLowerCase()) ?? null;
    } catch {
        return null;
    }
}

export function validateFeedUrl(value) {
    const url = absoluteUrl(value, "RSS 地址");
    const source = sourceForUrl(url.href);
    if (!source || url.hash) {
        throw new InputError(
            "UNSUPPORTED_FEED",
            "RSS 仅支持 mikanani.me、mikanime.tv、kisssub.org（含 www），不支持自定义端口或片段。",
        );
    }
    return { url: url.href, source };
}

export function isExplicitRssPath(pathname) {
    return (
        /(?:^|\/)(?:rss|feed)(?:\/|[._-]|$)/iu.test(pathname) || /\.(?:rss|atom)$/iu.test(pathname)
    );
}
