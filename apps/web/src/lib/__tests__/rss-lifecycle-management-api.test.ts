import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
afterEach(() => vi.unstubAllGlobals());
describe("local lifecycle management client", () => {
    it("loads without response caching or a mutation body", async () => {
        const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: {} }) });
        vi.stubGlobal("fetch", fetch);
        await api.rss.getLifecycleManagement(12);
        expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/rss/drafts/12/lifecycle-management", {
            credentials: "include",
            cache: "no-store",
            headers: {},
        });
    });
    it("saves only an explicit versioned local policy", async () => {
        const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: {} }) });
        vi.stubGlobal("fetch", fetch);
        const input = { enabled: false, intervalMinutes: 60, expectedRevision: 4 };
        await api.rss.saveLifecyclePolicy(12, input);
        expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/rss/drafts/12/lifecycle-policy", {
            credentials: "include",
            method: "PUT",
            body: JSON.stringify(input),
            headers: { "Content-Type": "application/json" },
        });
    });
    it("records advice without posting any user, execution or trigger flag", async () => {
        const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: {} }) });
        vi.stubGlobal("fetch", fetch);
        await api.rss.checkLifecycle(12);
        expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/rss/drafts/12/lifecycle-check", {
            credentials: "include",
            method: "POST",
            headers: { "Content-Type": "application/json" },
        });
    });
});
