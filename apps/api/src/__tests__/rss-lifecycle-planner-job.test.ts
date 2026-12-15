import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("../services/rss-lifecycle-planner.js", () => ({ runDueRssLifecycleChecks: mocks.run }));
const { startRssLifecyclePlanner } = await import("../jobs/rss-lifecycle-planner.js");
beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.stubEnv("RSS_LIFECYCLE_DRY_RUN_ENABLED", "false");
    mocks.run.mockResolvedValue({});
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});
describe("independent default-off local advice polling", () => {
    it("allocates no timer or DB work by default", () => {
        expect(startRssLifecyclePlanner()).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
        expect(mocks.run).not.toHaveBeenCalled();
    });
    it("starts one unref'ed timer only when explicitly configured and can stop", async () => {
        vi.stubEnv("RSS_LIFECYCLE_DRY_RUN_ENABLED", "true");
        const handle = startRssLifecyclePlanner()!;
        expect(vi.getTimerCount()).toBe(1);
        expect(mocks.run).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(mocks.run).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(1);
        await handle.stop();
        expect(vi.getTimerCount()).toBe(0);
    });
    it("does not overlap a slow poll, and stop waits without scheduling another", async () => {
        let finish!: (value: unknown) => void;
        mocks.run.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finish = resolve;
                }),
        );
        vi.stubEnv("RSS_LIFECYCLE_DRY_RUN_ENABLED", "true");
        const handle = startRssLifecyclePlanner()!;
        await vi.advanceTimersByTimeAsync(180_000);
        expect(mocks.run).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
        let stopped = false;
        const done = handle.stop().then(() => {
            stopped = true;
        });
        expect(stopped).toBe(false);
        finish({});
        await done;
        await vi.advanceTimersByTimeAsync(120_000);
        expect(mocks.run).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });
    it("contains failures and logs only a fixed message, not the raw exception", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        mocks.run.mockRejectedValueOnce(new Error("synthetic-private-credential-sentinel"));
        vi.stubEnv("RSS_LIFECYCLE_DRY_RUN_ENABLED", "true");
        const handle = startRssLifecyclePlanner()!;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(warn.mock.calls)).not.toContain("credential-sentinel");
        expect(vi.getTimerCount()).toBe(1);
        await handle.stop();
    });
});
