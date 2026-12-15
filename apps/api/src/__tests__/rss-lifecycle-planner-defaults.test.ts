import { afterEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
    db: vi.fn(() => {
        throw new Error("default-off must not access DB");
    }),
}));
vi.mock("@trakt-dashboard/db", async () => ({
    ...(await vi.importActual<typeof import("@trakt-dashboard/db")>("@trakt-dashboard/db")),
    getDb: mocks.db,
}));
const { runDueRssLifecycleChecks, recordRssLifecycleCheck } =
    await import("../services/rss-lifecycle-planner.js");
afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
});
describe("default-off lifecycle planner", () => {
    it.each([undefined, "false", "TRUE", "1"])(
        "does no DB work when process flag is %s",
        async (value) => {
            vi.stubEnv("RSS_LIFECYCLE_DRY_RUN_ENABLED", value);
            expect(await runDueRssLifecycleChecks()).toMatchObject({
                workerEnabled: false,
                examined: 0,
                executionAllowed: false,
            });
            expect(mocks.db).not.toHaveBeenCalled();
        },
    );
    it("refuses a scheduled observation when the independent process flag is off", async () => {
        vi.stubEnv("RSS_LIFECYCLE_DRY_RUN_ENABLED", "false");
        expect(await recordRssLifecycleCheck(7, 12, "scheduled")).toEqual({
            outcome: "superseded",
            executionAllowed: false,
        });
        expect(mocks.db).not.toHaveBeenCalled();
    });
});
