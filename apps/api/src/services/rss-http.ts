import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { XMLParser } from "fast-xml-parser";
import type { RssSource } from "@trakt-dashboard/types";

const HOSTS: Record<RssSource, string[]> = {
    mikan: ["mikanani.me", "mikanime.tv", "www.mikanani.me", "www.mikanime.tv"],
    kisssub: ["kisssub.org", "www.kisssub.org"],
};
const configuredOrigins = (name: string) =>
    (process.env[name] ?? "")
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean);

export function validateNasOrigin(value: string): string {
    const url = new URL(value);
    if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        (url.pathname !== "/" && url.pathname !== "")
    ) {
        throw new Error("NAS地址必须是无凭据/路径/查询的HTTP(S) origin");
    }
    if (!configuredOrigins("RSS_NAS_ALLOWED_ORIGINS").includes(url.origin)) {
        throw new Error("NAS地址未在服务端RSS_NAS_ALLOWED_ORIGINS白名单中");
    }
    return url.origin;
}

export function validateFeedUrl(value: string, source: RssSource): URL {
    const url = new URL(value);
    const explicit = configuredOrigins("RSS_FEED_ALLOWED_ORIGINS").includes(url.origin);
    if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.hash ||
        value.length > 4096
    ) {
        throw new Error("RSS链接格式不安全或过长");
    }
    if (
        !explicit &&
        (!HOSTS[source].includes(url.hostname.toLowerCase()) ||
            (url.port && !["80", "443"].includes(url.port)))
    ) {
        throw new Error("RSS来源不在当前模板的站点白名单中");
    }
    if (!explicit && !/(?:rss|feed)/i.test(url.pathname))
        throw new Error("请选明确的RSS链接，而不是页面或下载链接");
    if (
        url.protocol === "http:" &&
        [...url.searchParams.keys()].some((k) =>
            /token|passkey|secret|api.?key|password|auth/i.test(k),
        )
    ) {
        throw new Error("含私有令牌的RSS必须使用HTTPS");
    }
    return url;
}

export function redactFeedUrl(value: string): string {
    const url = new URL(value);
    for (const key of [...url.searchParams.keys()]) url.searchParams.set(key, "***");
    return url.toString();
}

function privateAddress(address: string): boolean {
    if (isIP(address) === 4) {
        const [a, b] = address.split(".").map(Number);
        return (
            a === 0 ||
            a === 10 ||
            a === 127 ||
            (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168) ||
            (a === 100 && b >= 64 && b <= 127) ||
            a >= 224
        );
    }
    const s = address.toLowerCase();
    return (
        s === "::" ||
        s === "::1" ||
        s.startsWith("fc") ||
        s.startsWith("fd") ||
        s.startsWith("fe80:") ||
        s.startsWith("::ffff:") ||
        !isIP(address)
    );
}

async function boundedText(response: Response, maximum = 1_048_576): Promise<string> {
    if (Number(response.headers.get("content-length")) > maximum) throw new Error("来源响应过大");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("来源响应为空");
    const parts: Uint8Array[] = [];
    let size = 0;
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > maximum) throw new Error("来源响应超过大小限制");
            parts.push(value);
        }
    } finally {
        await reader.cancel().catch(() => {});
    }
    return Buffer.concat(parts).toString("utf8");
}

export async function readNasJson(
    origin: string,
    path: string,
    headers: Record<string, string>,
    body: unknown,
): Promise<unknown> {
    const base = validateNasOrigin(origin);
    if (!path.startsWith("/api/v1/rss/") && path !== "/do")
        throw new Error("NAS路径不在RSS适配白名单中");
    let response: Response;
    try {
        response = await fetch(base + path, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...headers },
            body: JSON.stringify(body),
            redirect: "error",
            signal: AbortSignal.timeout(10_000),
        });
    } catch {
        throw new Error("NAS连接失败或超时；结果可能不确定，请先读回，勿重复创建");
    }
    if (!response.ok) throw new Error(`NAS请求被拒绝（HTTP ${response.status}）`);
    try {
        return JSON.parse(await boundedText(response, 2_097_152));
    } catch {
        throw new Error("NAS响应不是有效的受控JSON");
    }
}

export async function fetchRssTitles(value: string, source: RssSource): Promise<string[]> {
    let url = validateFeedUrl(value, source);
    let response: Response | null = null;
    for (let redirects = 0; redirects <= 2; redirects++) {
        if (!configuredOrigins("RSS_FEED_ALLOWED_ORIGINS").includes(url.origin)) {
            const addresses = await lookup(url.hostname, { all: true });
            if (!addresses.length || addresses.some((v) => privateAddress(v.address)))
                throw new Error("RSS来源解析到非公开地址，已阻止请求");
        }
        try {
            response = await fetch(url, {
                redirect: "manual",
                signal: AbortSignal.timeout(10_000),
                headers: {
                    Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml",
                },
            });
        } catch {
            throw new Error("RSS来源连接失败或超时");
        }
        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get("location");
            if (!location || redirects === 2) throw new Error("RSS重定向无效或过多");
            const next = validateFeedUrl(new URL(location, url).toString(), source);
            if (next.origin !== url.origin)
                throw new Error("RSS跨origin重定向已阻止，避免泄露私有链接");
            url = next;
            continue;
        }
        break;
    }
    if (!response?.ok) throw new Error("RSS来源返回非成功状态");
    const text = await boundedText(response);
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error("RSS含DTD/实体声明，已拒绝解析");
    let parsed: Record<string, unknown>;
    try {
        parsed = new XMLParser({
            ignoreAttributes: false,
            processEntities: false,
            trimValues: true,
        }).parse(text);
    } catch {
        throw new Error("RSS XML解析失败");
    }
    const rss = parsed.rss as { channel?: { item?: unknown } } | undefined;
    const atom = parsed.feed as { entry?: unknown } | undefined;
    const items = rss?.channel?.item ?? atom?.entry;
    if (!items) throw new Error("RSS没有可验证条目，不能据空结果放行");
    const values = Array.isArray(items) ? items : [items];
    return values.slice(0, 100).map((entry: Record<string, unknown>) => {
        const title = entry.title;
        if (typeof title === "string" || typeof title === "number")
            return String(title).slice(0, 2000);
        if (title && typeof title === "object" && "#text" in title)
            return String((title as Record<string, unknown>)["#text"]).slice(0, 2000);
        return "";
    });
}
