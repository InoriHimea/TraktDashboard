import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { rssLifecyclePolicySchema } from "../services/rss-lifecycle-planning-rules.js";
const mocks = vi.hoisted(() => ({ get: vi.fn(), save: vi.fn(), check: vi.fn(), verify: vi.fn() }));
vi.mock("../services/rss-lifecycle-planner.js", () => ({
    getRssLifecycleManagement: mocks.get,
    saveRssLifecyclePolicy: mocks.save,
    recordRssLifecycleCheck: mocks.check,
}));
vi.mock("../services/rss.js", async () => ({
    ...(await vi.importActual<typeof import("../services/rss.js")>("../services/rss.js")),
    verifyRssExtensionKey: mocks.verify,
}));
const { rssRoutes, rssExtensionRoutes } = await import("../routes/rss.js");
const { authMiddleware, signToken } = await import("../middleware/auth.js");
const { RssError } = await import("../services/rss.js");
function app() {
    const root = new Hono(),
        user = new Hono();
    user.use("*", authMiddleware);
    user.route("/rss", rssRoutes);
    root.route("/api", user);
    root.route("/rss-extension", rssExtensionRoutes);
    return root;
}
const base = "/api/rss/drafts/12";
beforeEach(() => {
    vi.clearAllMocks();
    mocks.get.mockResolvedValue({
        policy: { enabled: false, executionAllowed: false },
        checks: [],
    });
    mocks.save.mockImplementation(async (_u, _d, input) => rssLifecyclePolicySchema.parse(input));
    mocks.check.mockResolvedValue({ outcome: "recorded", executionAllowed: false });
    mocks.verify.mockResolvedValue(7);
});
async function request(path: string, method = "GET", body?: unknown) {
    const token = await signToken(7);
    return app().request(path, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
}
describe("owner-only local lifecycle management routes", () => {
    it.each([
        ["lifecycle-management", "GET"],
        ["lifecycle-policy", "PUT"],
        ["lifecycle-check", "POST"],
    ])("requires ordinary authentication for %s", async (path, method) => {
        expect((await app().request(`${base}/${path}`, { method })).status).toBe(401);
        expect(mocks.get).not.toHaveBeenCalled();
        expect(mocks.save).not.toHaveBeenCalled();
        expect(mocks.check).not.toHaveBeenCalled();
    });
    it("GET is no-store and cannot change policy via query fields", async () => {
        const response = await request(`${base}/lifecycle-management?userId=9&enabled=true`);
        expect(response.status).toBe(200);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        expect(mocks.get).toHaveBeenCalledExactlyOnceWith(7, 12);
        expect(mocks.save).not.toHaveBeenCalled();
        expect(mocks.check).not.toHaveBeenCalled();
    });
    it("saves only the owner-scoped explicit versioned local policy", async () => {
        const input = { enabled: true, intervalMinutes: 60, expectedRevision: 0 };
        expect((await request(`${base}/lifecycle-policy`, "PUT", input)).status).toBe(200);
        expect(mocks.save).toHaveBeenCalledExactlyOnceWith(7, 12, input);
    });
    it.each([
        { enabled: true, intervalMinutes: 1, expectedRevision: 0 },
        { enabled: true, intervalMinutes: 60, expectedRevision: 0, execute: true },
    ])("rejects invalid policy fields", async (input) => {
        expect((await request(`${base}/lifecycle-policy`, "PUT", input)).status).toBe(400);
    });
    it.each([{ execute: true }, { userId: 9 }, { trigger: "scheduled" }, { mode: "enable" }])(
        "does not accept execution, target-user or trigger flags",
        async (input) => {
            expect((await request(`${base}/lifecycle-check`, "POST", input)).status).toBe(400);
            expect(mocks.check).not.toHaveBeenCalled();
        },
    );
    it("manual check passes only the authenticated owner and draft, no external action", async () => {
        const response = await request(`${base}/lifecycle-check`, "POST");
        expect(await response.json()).toEqual({
            data: { outcome: "recorded", executionAllowed: false },
        });
        expect(mocks.check).toHaveBeenCalledExactlyOnceWith(7, 12);
    });
    it.each(["0", "-1", "2147483648"])("rejects invalid ID %s before querying", async (id) => {
        expect((await request(`/api/rss/drafts/${id}/lifecycle-management`)).status).toBe(400);
        expect(mocks.get).not.toHaveBeenCalled();
    });
    it("retains revision conflicts instead of falsely reporting saved", async () => {
        mocks.save.mockRejectedValueOnce(new RssError(409, "策略已变化"));
        expect(
            (
                await request(`${base}/lifecycle-policy`, "PUT", {
                    enabled: false,
                    intervalMinutes: 60,
                    expectedRevision: 0,
                })
            ).status,
        ).toBe(409);
    });
    it("does not expose private errors or a previous candidate on read failure", async () => {
        mocks.get.mockRejectedValueOnce(new Error("synthetic-private-sentinel"));
        const response = await request(`${base}/lifecycle-management`);
        expect(response.status).toBe(502);
        expect(await response.text()).not.toContain("private-sentinel");
    });
    it("rejects a scoped extension key on ordinary management routes", async () => {
        expect(
            (
                await app().request(`${base}/lifecycle-management`, {
                    headers: { Authorization: "Bearer rssx_fixture" },
                })
            ).status,
        ).toBe(401);
        expect(mocks.get).not.toHaveBeenCalled();
    });
    it.each([
        ["lifecycle-management", "GET"],
        ["lifecycle-policy", "PUT"],
        ["lifecycle-check", "POST"],
    ])("never exposes %s on the extension surface", async (path, method) => {
        expect(
            (
                await app().request(`/rss-extension/drafts/12/${path}`, {
                    method,
                    headers: { Authorization: "Bearer rssx_fixture" },
                })
            ).status,
        ).toBe(404);
        expect(mocks.get).not.toHaveBeenCalled();
        expect(mocks.save).not.toHaveBeenCalled();
        expect(mocks.check).not.toHaveBeenCalled();
    });
});
