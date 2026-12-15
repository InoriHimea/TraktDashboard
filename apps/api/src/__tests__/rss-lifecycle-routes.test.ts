import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ preview: vi.fn(), verify: vi.fn() }));
vi.mock("../services/rss-lifecycle.js", () => ({ previewRssLifecycle: mocks.preview }));
vi.mock("../services/rss.js", async () => ({
    ...(await vi.importActual<typeof import("../services/rss.js")>("../services/rss.js")),
    verifyRssExtensionKey: mocks.verify,
}));
const { rssRoutes, rssExtensionRoutes } = await import("../routes/rss.js");
const { RssError } = await import("../services/rss.js");
const { authMiddleware, signToken } = await import("../middleware/auth.js");
function app() {
    const root = new Hono();
    const user = new Hono();
    user.use("*", authMiddleware);
    user.route("/rss", rssRoutes);
    root.route("/api", user);
    root.route("/rss-extension", rssExtensionRoutes);
    return root;
}
const path = "/api/rss/drafts/12/lifecycle-preview";
beforeEach(() => {
    vi.clearAllMocks();
    mocks.verify.mockResolvedValue(7);
    mocks.preview.mockResolvedValue({
        draftId: 12,
        readOnly: true,
        executionAllowed: false,
        remoteVerified: false,
        freshness: "unverified",
        decision: "pause-candidate",
        reasons: [],
    });
});
afterEach(() => vi.restoreAllMocks());

describe("ordinary user only, read-only RSS lifecycle route", () => {
    it("requires ordinary user authentication before any database read", async () => {
        expect((await app().request(path)).status).toBe(401);
        expect(mocks.preview).not.toHaveBeenCalled();
    });
    it("returns no-store data and obtains the user from authentication, not query/body", async () => {
        const token = await signToken(7);
        const response = await app().request(`${path}?userId=999&execute=true`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        expect(mocks.preview).toHaveBeenCalledExactlyOnceWith(7, 12);
        expect(await response.json()).toMatchObject({
            data: { executionAllowed: false, remoteVerified: false, freshness: "unverified" },
        });
    });
    it("works through the ordinary session cookie without adding extension privileges", async () => {
        const token = await signToken(9);
        const response = await app().request(path, { headers: { Cookie: `session=${token}` } });
        expect(response.status).toBe(200);
        expect(mocks.preview).toHaveBeenCalledExactlyOnceWith(9, 12);
    });
    it("rejects a scoped extension key on the user endpoint", async () => {
        expect(
            (await app().request(path, { headers: { Authorization: "Bearer rssx_fixture" } }))
                .status,
        ).toBe(401);
        expect(mocks.preview).not.toHaveBeenCalled();
    });
    it("does not add a lifecycle endpoint to the extension surface", async () => {
        expect(
            (
                await app().request("/rss-extension/drafts/12/lifecycle-preview", {
                    headers: { Authorization: "Bearer rssx_fixture" },
                })
            ).status,
        ).toBe(404);
        expect(mocks.preview).not.toHaveBeenCalled();
    });
    it.each(["0", "-1", "1.5", "NaN", "2147483648", "999999999999999999999999"])(
        'rejects invalid draft ID "%s" before any read',
        async (id) => {
            const token = await signToken(7);
            expect(
                (
                    await app().request(`/api/rss/drafts/${id}/lifecycle-preview`, {
                        headers: { Authorization: `Bearer ${token}` },
                    })
                ).status,
            ).toBe(400);
            expect(mocks.preview).not.toHaveBeenCalled();
        },
    );
    it("does not expose a mutation/execution method", async () => {
        const token = await signToken(7);
        expect(
            (
                await app().request(path, {
                    method: "POST",
                    headers: { Authorization: `Bearer ${token}` },
                })
            ).status,
        ).toBe(404);
        expect(mocks.preview).not.toHaveBeenCalled();
    });
    it("preserves owner-scoped missing draft semantics", async () => {
        mocks.preview.mockRejectedValueOnce(new RssError(404, "RSS草稿不存在"));
        const token = await signToken(7);
        expect(
            (await app().request(path, { headers: { Authorization: `Bearer ${token}` } })).status,
        ).toBe(404);
    });
    it("fails closed on read failure without leaking database or provider error details", async () => {
        mocks.preview.mockRejectedValueOnce(new Error("private-database-sentinel"));
        const token = await signToken(7);
        const response = await app().request(path, {
            headers: { Authorization: `Bearer ${token}` },
        });
        expect(response.status).toBe(502);
        expect(await response.text()).not.toContain("private-database-sentinel");
    });
});
