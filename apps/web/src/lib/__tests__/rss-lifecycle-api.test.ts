import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";

afterEach(() => vi.unstubAllGlobals());
describe("RSS local lifecycle API client", () => {
    it("uses only the authenticated user GET route and disables response caching", async () => {
        const data = { data: { readOnly: true, executionAllowed: false } };
        const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => data });
        vi.stubGlobal("fetch", fetch);
        expect(await api.rss.previewLifecycle(12)).toEqual(data);
        expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/rss/drafts/12/lifecycle-preview", {
            credentials: "include",
            cache: "no-store",
            headers: {},
        });
    });
    it("rejects failed reads instead of returning the last candidate", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue({
                ok: false,
                status: 502,
                json: async () => ({ error: "read failed" }),
            }),
        );
        await expect(api.rss.previewLifecycle(12)).rejects.toMatchObject({ status: 502 });
    });
});
