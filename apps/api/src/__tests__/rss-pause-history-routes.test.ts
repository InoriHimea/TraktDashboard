import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ list: vi.fn(), verify: vi.fn() }));
vi.mock("@trakt-dashboard/db", async () => ({
    ...(await vi.importActual<typeof import("@trakt-dashboard/db")>("@trakt-dashboard/db")),
    getDb: () => {
        throw new Error("REAL_DB_FORBIDDEN");
    },
}));
vi.mock("../services/rss-pause-history.js", async () => ({
    ...(await vi.importActual<typeof import("../services/rss-pause-history.js")>(
        "../services/rss-pause-history.js",
    )),
    listRssPauseActions: mocks.list,
}));
vi.mock("../services/rss.js", async () => ({
    ...(await vi.importActual<typeof import("../services/rss.js")>("../services/rss.js")),
    verifyRssExtensionKey: mocks.verify,
}));
const { rssRoutes, rssExtensionRoutes } = await import("../routes/rss.js");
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
const page = {
    actions: [],
    nextCursor: null,
    historical: true,
    remoteVerified: false,
    executionAllowed: false,
};
beforeEach(() => {
    vi.resetAllMocks();
    mocks.list.mockResolvedValue(page);
    mocks.verify.mockResolvedValue(7);
});
async function request(query = "", method = "GET") {
    const token = await signToken(7);
    return app().request(`/api/rss/pause-actions${query}`, {
        method,
        headers: { Authorization: `Bearer ${token}` },
    });
}

describe("RSS pause history read-only API", () => {
    it("requires an authenticated normal user", async () => {
        expect((await app().request("/api/rss/pause-actions")).status).toBe(401);
        expect(mocks.list).not.toHaveBeenCalled();
    });
    it("does not accept plugin credentials as a normal user", async () => {
        const response = await app().request("/api/rss/pause-actions", {
            headers: { Authorization: "Bearer rssx_test-key" },
        });
        expect(response.status).toBe(401);
        expect(mocks.list).not.toHaveBeenCalled();
    });
    it("does not expose history through the plugin surface", async () => {
        const response = await app().request("/rss-extension/pause-actions", {
            headers: { Authorization: "Bearer rssx_test-key" },
        });
        expect(response.status).toBe(404);
        expect(mocks.list).not.toHaveBeenCalled();
    });
    it("takes owner only from the authenticated session and uses bounded defaults", async () => {
        const response = await request();
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ data: page });
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        expect(mocks.list).toHaveBeenCalledExactlyOnceWith(7, { limit: 20 });
    });
    it("passes a valid cursor and limit as numbers", async () => {
        expect((await request("?beforeId=51&limit=10")).status).toBe(200);
        expect(mocks.list).toHaveBeenCalledExactlyOnceWith(7, { beforeId: 51, limit: 10 });
    });
    it.each([
        "?beforeId=0",
        "?beforeId=-1",
        "?beforeId=01",
        "?beforeId=1e3",
        "?beforeId=2147483648",
        "?limit=0",
        "?limit=51",
        "?limit=1.5",
        "?limit=",
        "?userId=2",
        "?beforeId=4&beforeId=5",
        "?limit=2&limit=2",
    ])("rejects ambiguous or invalid query %s", async (query) => {
        const response = await request(query);
        expect(response.status).toBe(400);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        expect(mocks.list).not.toHaveBeenCalled();
    });
    it.each(["POST", "PUT", "DELETE"])("offers no %s operation", async (method) => {
        expect((await request("", method)).status).toBe(404);
        expect(mocks.list).not.toHaveBeenCalled();
    });
    it("does not expose database error details or report an empty successful page", async () => {
        mocks.list.mockRejectedValueOnce(new Error("DB_PRIVATE_DETAIL"));
        const response = await request();
        expect(response.status).toBe(502);
        const text = await response.text();
        expect(text).not.toContain("DB_PRIVATE_DETAIL");
        expect(text).not.toContain('"data"');
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    });
});
