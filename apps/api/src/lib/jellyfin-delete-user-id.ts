const GUID = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export function normalizeJellyfinDeleteUserId(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const id = value.trim();
    if (!GUID.test(id)) return null;
    const normalized = id.replaceAll("-", "").toLowerCase();
    return normalized === "0".repeat(32) ? null : normalized;
}
