const MAX_URL_LENGTH = 8192;
const MAX_DECODE_LAYERS = 4;

function unsafePath(): never {
    throw new Error("WebDAV target is outside the backup folder or has an unsafe path");
}

function hasControls(value: string): boolean {
    return Array.from(value).some((character) => {
        const code = character.charCodeAt(0);
        return code <= 31 || code === 127;
    });
}

// Decoding is only a negative check on individual segments, never a containment test.
function validateSegment(value: string): void {
    let layer = value;
    for (let depth = 0; depth <= MAX_DECODE_LAYERS; depth += 1) {
        if (/[\\/?#;:]/u.test(layer) || /[. ]$/u.test(layer) || hasControls(layer)) {
            unsafePath();
        }
        const encoded = /%[0-9a-f]{2}/iu.test(layer);
        if (!encoded) {
            // A literal percent produced by decoding %25 is a valid filename character.
            if (depth === 0 && layer.includes("%")) unsafePath();
            return;
        }
        if (depth === MAX_DECODE_LAYERS) unsafePath();
        try {
            layer = decodeURIComponent(layer);
        } catch {
            unsafePath();
        }
    }
}

function validateReference(value: string): void {
    if (
        typeof value !== "string" ||
        !value ||
        value.length > MAX_URL_LENGTH ||
        hasControls(value) ||
        /[\\?#]/u.test(value)
    ) {
        unsafePath();
    }
    const authority =
        /^[a-z][a-z0-9+.-]*:\/\//iu.exec(value)?.[0] ?? (value.startsWith("//") ? "//" : "");
    if (!authority && /^[a-z][a-z0-9+.-]*:/iu.test(value)) unsafePath();
    const start = authority ? value.indexOf("/", authority.length) : 0;
    const path = start < 0 ? "" : value.slice(start);
    const segments = path.split("/");
    for (const [index, segment] of segments.entries()) {
        if (!segment) {
            if (index > 0 && index < segments.length - 1) unsafePath();
            continue;
        }
        validateSegment(segment);
    }
}

function encodedPathKey(value: string): string {
    return value.replace(/%[0-9a-f]{2}/giu, (escape) => escape.toUpperCase());
}

export function webdavBackupFolder(baseUrl: string): URL {
    // Check the raw reference before WHATWG URL erases dot segments or controls.
    validateReference(baseUrl);
    let base: URL;
    try {
        base = new URL(baseUrl);
    } catch {
        throw new Error("WebDAV configured URL must be an absolute HTTP(S) directory");
    }
    if (!["http:", "https:"].includes(base.protocol) || base.username || base.password) {
        throw new Error("WebDAV configured URL must be HTTP(S) without URL credentials");
    }
    base.pathname = `${base.pathname.replace(/\/+$/u, "")}/MediaDashBackups/`;
    if (base.href.length > MAX_URL_LENGTH) unsafePath();
    return base;
}

export function resolveWebDAVBackupUrl(baseUrl: string, reference: string): URL {
    const folder = webdavBackupFolder(baseUrl);
    validateReference(reference);
    const target = new URL(reference, folder);
    if (target.origin !== folder.origin || target.username || target.password) {
        throw new Error("WebDAV target is outside the configured server");
    }
    if (
        !encodedPathKey(target.pathname).startsWith(encodedPathKey(folder.pathname)) ||
        target.pathname.endsWith("/") ||
        target.href.length > MAX_URL_LENGTH
    ) {
        unsafePath();
    }
    return target;
}

export function webdavUploadUrl(baseUrl: string, filename: string): URL {
    if (typeof filename !== "string" || !filename || /[\\/]/u.test(filename)) unsafePath();
    let encoded: string;
    try {
        encoded = encodeURIComponent(filename);
    } catch {
        unsafePath();
    }
    return resolveWebDAVBackupUrl(baseUrl, encoded);
}

export function decodeWebDAVHref(value: string): string {
    const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
    return value.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/giu, (_entity, name: string) => {
        if (!name.startsWith("#")) return named[name.toLowerCase()];
        const hex = name[1].toLowerCase() === "x";
        const point = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (
            !Number.isSafeInteger(point) ||
            point > 0x10ffff ||
            (point >= 0xd800 && point <= 0xdfff)
        ) {
            unsafePath();
        }
        return String.fromCodePoint(point);
    });
}
