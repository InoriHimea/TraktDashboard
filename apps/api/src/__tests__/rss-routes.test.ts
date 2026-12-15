import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    templates: vi.fn(),
    draft: vi.fn(),
    preview: vi.fn(),
    submit: vi.fn(),
    connection: vi.fn(),
    saveConnection: vi.fn(),
    verify: vi.fn(),
}));
vi.mock("../services/rss.js", async () => {
    const actual = await vi.importActual<typeof import("../services/rss.js")>("../services/rss.js");
    return {
        ...actual,
        listRssTemplates: mocks.templates,
        createRssDraft: mocks.draft,
        previewRssDraft: mocks.preview,
        submitRssDraft: mocks.submit,
        getRssConnection: mocks.connection,
        saveRssConnection: mocks.saveConnection,
        verifyRssExtensionKey: mocks.verify,
    };
});
vi.mock("@trakt-dashboard/db", async () => ({
    ...(await vi.importActual<typeof import("@trakt-dashboard/db")>("@trakt-dashboard/db")),
    getDb: () => {
        throw new Error("TEST_REAL_DB_FORBIDDEN");
    },
}));
const { RssError } = await import("../services/rss.js");
const { rssRoutes, rssExtensionRoutes } = await import("../routes/rss.js");
const { authMiddleware, signToken } = await import("../middleware/auth.js");

function app() {
    const root = new Hono();
    const api = new Hono();
    api.use("*", authMiddleware);
    api.route("/rss", rssRoutes);
    root.route("/api", api);
    root.route("/rss-extension", rssExtensionRoutes);
    return root;
}
const payload = {
    requestId: "00000000-0000-4000-8000-000000000001",
    feedUrl: "https://mikanani.me/RSS/Bangumi?bangumiId=42",
    templateId: 1,
    binding: {
        tmdbId: 42,
        title: "测试番剧",
        aliases: [],
        season: 2,
        confirmSingleSeasonFeed: true,
    },
    mode: "draft",
};
beforeEach(() => {
    vi.clearAllMocks();
    mocks.verify.mockImplementation(async (token: string) =>
        token === "rssx_test-key" ? 7 : null,
    );
    mocks.templates.mockResolvedValue([
        { id: 1, name: "模板", source: "mikan", config: { savePath: "/private", parserId: 1 } },
    ]);
    mocks.draft.mockResolvedValue({ id: 9, status: "draft", remoteTaskId: null, error: null });
    mocks.preview.mockResolvedValue({ id: 9, status: "ready", remoteTaskId: null, error: null });
    mocks.submit.mockResolvedValue({
        id: 9,
        status: "created-disabled",
        remoteTaskId: 88,
        error: null,
    });
});
afterEach(() => vi.restoreAllMocks());

describe("RSS user API authentication", () => {
    it("requires a real user session for template/connection management", async () => {
        const response = await app().request("/api/rss/connection");
        expect(response.status).toBe(401);
        expect(mocks.connection).not.toHaveBeenCalled();
    });
    it("accepts the ordinary JWT only on the user API", async () => {
        const token = await signToken(7);
        expect(
            (
                await app().request("/api/rss/templates", {
                    headers: { Authorization: `Bearer ${token}` },
                })
            ).status,
        ).toBe(200);
        expect(mocks.templates).toHaveBeenCalledWith(7);
        expect(
            (
                await app().request("/rss-extension/templates", {
                    headers: { Authorization: `Bearer ${token}` },
                })
            ).status,
        ).toBe(401);
    });
    it("does not elevate a scoped opaque key into the ordinary settings API", async () => {
        expect(
            (
                await app().request("/api/rss/connection", {
                    headers: { Authorization: "Bearer rssx_test-key" },
                })
            ).status,
        ).toBe(401);
        expect(mocks.connection).not.toHaveBeenCalled();
    });
    it("validates record IDs before invoking any mutation", async () => {
        const token = await signToken(7);
        const response = await app().request("/api/rss/drafts/0/submit", {
            method: "POST",
            headers: { Authorization: `Bearer ${token}` },
        });
        expect(response.status).toBe(400);
        expect(mocks.submit).not.toHaveBeenCalled();
    });
});

describe("RSS connection version contract", () => {
    const dto = {
        origin: "https://nas.test",
        hasReadToken: false,
        hasSessionCookie: false,
        allowCreateDisabled: false,
        revision: 1,
    };
    async function put(input: unknown) {
        const token = await signToken(7);
        return app().request("/api/rss/connection", {
            method: "PUT",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify(input),
        });
    }
    it.each([undefined, null, -1, 0.5, "1", 2_147_483_647])(
        "rejects invalid revision %s before the save service",
        async (expectedRevision) => {
            const response = await put({ origin: dto.origin, expectedRevision });
            expect(response.status).toBe(400);
            expect(response.headers.get("Cache-Control")).toBe("private, no-store");
            expect(mocks.saveConnection).not.toHaveBeenCalled();
        },
    );
    it("passes the authenticated user and required revision to save", async () => {
        mocks.saveConnection.mockResolvedValueOnce(dto);
        const body = { origin: dto.origin, expectedRevision: 0, allowCreateDisabled: false };
        const response = await put(body);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ data: dto });
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        expect(mocks.saveConnection).toHaveBeenCalledExactlyOnceWith(7, body);
        expect(mocks.submit).not.toHaveBeenCalled();
    });
    it("surfaces a save conflict without retrying", async () => {
        mocks.saveConnection.mockRejectedValueOnce(new RssError(409, "配置已变化"));
        const response = await put({ origin: dto.origin, expectedRevision: 1 });
        expect(response.status).toBe(409);
        expect(mocks.saveConnection).toHaveBeenCalledTimes(1);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    });
    it("returns the read revision without permitting HTTP caching", async () => {
        mocks.connection.mockResolvedValueOnce(dto);
        const token = await signToken(7);
        const response = await app().request("/api/rss/connection", {
            headers: { Authorization: `Bearer ${token}` },
        });
        expect(await response.json()).toEqual({ data: dto });
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    });
});

describe("isolated extension surface", () => {
    it("returns only template summaries, not private configuration", async () => {
        const response = await app().request("/rss-extension/templates", {
            headers: { Authorization: "Bearer rssx_test-key" },
        });
        expect(await response.json()).toEqual({ data: [{ id: 1, name: "模板", source: "mikan" }] });
    });
    it("does not accept a cookie as plugin authorization", async () => {
        const token = await signToken(7);
        expect(
            (
                await app().request("/rss-extension/templates", {
                    headers: { Cookie: `session=${token}` },
                })
            ).status,
        ).toBe(401);
    });
    it("creates a draft without previewing or contacting NAS by default", async () => {
        const response = await app().request("/rss-extension/push", {
            method: "POST",
            headers: { Authorization: "Bearer rssx_test-key", "Content-Type": "application/json" },
            body: JSON.stringify(payload),
        });
        expect(await response.json()).toEqual({
            data: { draftId: 9, status: "draft", remoteTaskId: null, error: null },
        });
        expect(mocks.draft).toHaveBeenCalledWith(7, payload);
        expect(mocks.preview).not.toHaveBeenCalled();
        expect(mocks.submit).not.toHaveBeenCalled();
    });
    it("only creates a disabled task after explicit mode and server-side checks", async () => {
        const response = await app().request("/rss-extension/push", {
            method: "POST",
            headers: { Authorization: "Bearer rssx_test-key", "Content-Type": "application/json" },
            body: JSON.stringify({ ...payload, mode: "create-disabled" }),
        });
        expect(await response.json()).toMatchObject({
            data: { status: "created-disabled", remoteTaskId: 88 },
        });
        expect(mocks.preview).toHaveBeenCalledWith(7, 9);
        expect(mocks.submit).toHaveBeenCalledWith(7, 9);
    });
    it("does not expose connection management under the plugin route", async () => {
        const response = await app().request("/rss-extension/connection", {
            method: "PUT",
            headers: { Authorization: "Bearer rssx_test-key" },
        });
        expect(response.status).toBe(404);
    });
    it("rejects unsupported mode and malicious extra fields", async () => {
        const response = await app().request("/rss-extension/push", {
            method: "POST",
            headers: { Authorization: "Bearer rssx_test-key", "Content-Type": "application/json" },
            body: JSON.stringify({ ...payload, mode: "enable", nasUrl: "http://internal" }),
        });
        expect(response.status).toBe(400);
        expect(mocks.draft).not.toHaveBeenCalled();
    });
});
