import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    preview: vi.fn(),
    confirm: vi.fn(),
    available: vi.fn(),
    verify: vi.fn(),
}));
vi.mock("@trakt-dashboard/db", async () => ({
    ...(await vi.importActual<typeof import("@trakt-dashboard/db")>("@trakt-dashboard/db")),
    getDb: () => {
        throw new Error("REAL_DB_FORBIDDEN");
    },
}));
vi.mock("../services/rss-manual-pause.js", () => ({
    previewRssManualPause: mocks.preview,
    confirmRssManualPause: mocks.confirm,
    getRssManualPauseAvailability: mocks.available,
}));
vi.mock("../services/rss.js", async () => ({
    ...(await vi.importActual<typeof import("../services/rss.js")>("../services/rss.js")),
    verifyRssExtensionKey: mocks.verify,
}));
const { rssRoutes, rssExtensionRoutes } = await import("../routes/rss.js");
const { authMiddleware, signToken } = await import("../middleware/auth.js");
const { RssError } = await import("../services/rss.js");
function app() {
    const root = new Hono();
    const user = new Hono();
    user.use("*", authMiddleware);
    user.route("/rss", rssRoutes);
    root.route("/api", user);
    root.route("/rss-extension", rssExtensionRoutes);
    return root;
}
async function request(path: string, body?: string, extra: Record<string, string> = {}) {
    const token = await signToken(7);
    return app().request(`/api/rss/manual-pause${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...extra },
        ...(body === undefined ? {} : { body }),
    });
}
const previewInput = { taskId: 42, expectedConnectionRevision: 4 };
const confirmationInput = {
    confirmation: "opaque",
    confirmWholeTask: true,
    acceptGlobalSchedulerRebuild: true,
};
beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("API_SECRET", "synthetic-route-secret-at-least-32-characters");
    vi.stubGlobal(
        "fetch",
        vi.fn(() => {
            throw new Error("REAL_NETWORK_FORBIDDEN");
        }),
    );
    mocks.available.mockReturnValue({ enabled: false, scope: "whole-task", automatic: false });
    mocks.preview.mockResolvedValue({ taskId: 42, confirmation: "opaque" });
    mocks.confirm.mockResolvedValue({ status: "not_started", code: "TARGET_HELD" });
    mocks.verify.mockResolvedValue(7);
});
afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

describe("manual pause authenticated route wiring", () => {
    it.each(["", "/preview", "/confirm"])("rejects unauthenticated %s", async (path) => {
        const response = await app().request(`/api/rss/manual-pause${path}`, {
            method: path ? "POST" : "GET",
        });
        expect(response.status).toBe(401);
        expect(mocks.available).not.toHaveBeenCalled();
        expect(mocks.preview).not.toHaveBeenCalled();
        expect(mocks.confirm).not.toHaveBeenCalled();
    });
    it.each(["/preview", "/confirm"])("does not accept plugin credentials for %s", async (path) => {
        const response = await app().request(`/api/rss/manual-pause${path}`, {
            method: "POST",
            headers: { Authorization: "Bearer rssx_synthetic" },
        });
        expect(response.status).toBe(401);
        expect(mocks.preview).not.toHaveBeenCalled();
        expect(mocks.confirm).not.toHaveBeenCalled();
    });
    it.each(["", "/preview", "/confirm"])(
        "does not expose %s on the extension surface",
        async (path) => {
            const response = await app().request(`/rss-extension/manual-pause${path}`, {
                method: path ? "POST" : "GET",
                headers: { Authorization: "Bearer rssx_synthetic" },
            });
            expect(response.status).toBe(404);
            expect(mocks.available).not.toHaveBeenCalled();
            expect(mocks.preview).not.toHaveBeenCalled();
            expect(mocks.confirm).not.toHaveBeenCalled();
        },
    );
    it("provides a no-store default-off capability without executing", async () => {
        const response = await request("");
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            data: { enabled: false, scope: "whole-task", automatic: false },
        });
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        expect(mocks.preview).not.toHaveBeenCalled();
        expect(mocks.confirm).not.toHaveBeenCalled();
    });
    it("takes preview ownership from auth, not a query parameter", async () => {
        const response = await request("/preview?userId=99", JSON.stringify(previewInput));
        expect(response.status).toBe(200);
        expect(mocks.preview).toHaveBeenCalledExactlyOnceWith(7, previewInput);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        expect(mocks.confirm).not.toHaveBeenCalled();
    });
    it("passes explicit confirmation only through its authenticated POST", async () => {
        const response = await request("/confirm", JSON.stringify(confirmationInput));
        expect(response.status).toBe(200);
        expect(mocks.confirm).toHaveBeenCalledExactlyOnceWith(7, confirmationInput);
        expect(await response.json()).toEqual({
            data: { status: "not_started", code: "TARGET_HELD" },
        });
    });
    it.each(["/preview", "/confirm"])("does not mutate through GET %s", async (path) => {
        expect((await request(path)).status).toBe(404);
        expect(mocks.preview).not.toHaveBeenCalled();
        expect(mocks.confirm).not.toHaveBeenCalled();
    });
    it.each(["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"])(
        "rejects %s before service invocation",
        async (contentType) => {
            const response = await request("/confirm", JSON.stringify(confirmationInput), {
                "Content-Type": contentType,
            });
            expect(response.status).toBe(400);
            expect(response.headers.get("Cache-Control")).toBe("private, no-store");
            expect(mocks.confirm).not.toHaveBeenCalled();
        },
    );
    it("rejects an explicitly cross-site request", async () => {
        const response = await request("/confirm", JSON.stringify(confirmationInput), {
            "Sec-Fetch-Site": "cross-site",
        });
        expect(response.status).toBe(403);
        expect(mocks.confirm).not.toHaveBeenCalled();
    });
    it("accepts JSON with charset for same-origin clients", async () => {
        expect(
            (
                await request("/preview", JSON.stringify(previewInput), {
                    "Content-Type": "application/json; charset=utf-8",
                    "Sec-Fetch-Site": "same-origin",
                })
            ).status,
        ).toBe(200);
    });
    it("rejects malformed JSON without reflecting input", async () => {
        const response = await request("/confirm", '{"SYNTHETIC_PRIVATE":"');
        expect(response.status).toBe(400);
        expect(await response.text()).not.toContain("SYNTHETIC_PRIVATE");
        expect(mocks.confirm).not.toHaveBeenCalled();
    });
    it("retains the existing 32KiB request cap", async () => {
        const response = await request(
            "/confirm",
            JSON.stringify({ confirmation: "a".repeat(32_769) }),
        );
        expect(response.status).toBe(413);
        expect(mocks.confirm).not.toHaveBeenCalled();
    });
    it.each([400, 403, 409, 502, 503])("preserves safe service error %s", async (status) => {
        mocks.confirm.mockRejectedValueOnce(new RssError(status, "受控失败"));
        const response = await request("/confirm", JSON.stringify(confirmationInput));
        expect(response.status).toBe(status);
        expect(await response.json()).toEqual({ error: "受控失败" });
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    });
    it("hides arbitrary upstream errors and does not return success data", async () => {
        mocks.confirm.mockRejectedValueOnce(new Error("SYNTHETIC_PRIVATE_COOKIE_AND_FEED"));
        const response = await request("/confirm", JSON.stringify(confirmationInput));
        expect(response.status).toBe(502);
        const text = await response.text();
        expect(text).not.toContain("SYNTHETIC_PRIVATE");
        expect(text).not.toContain('"data"');
    });
});
