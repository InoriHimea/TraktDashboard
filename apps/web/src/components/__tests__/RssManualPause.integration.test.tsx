import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ButtonHTMLAttributes } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RssManualPause } from "../RssManualPause";
import { setLocale, t } from "../../lib/i18n";

vi.mock("../ui/Button", () => ({
    Button: ({
        variant: _variant,
        loading: _loading,
        ...props
    }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; loading?: boolean }) => (
        <button {...props} />
    ),
}));
const now = Date.parse("2026-10-29T00:00:00Z");
const token = `v1:${"a".repeat(24)}:bb:${"c".repeat(32)}`;
const connection = {
    origin: "https://nas.example.test",
    hasReadToken: false,
    hasSessionCookie: true,
    allowCreateDisabled: false,
    revision: 4,
};
const fetchMock = vi.fn<typeof fetch>();
let enabled = true;
let rejectConfirmation = false;
let corruptPreview = false;
let outcome: unknown;
const button = (key: string) => screen.getByRole("button", { name: t(`rss.manualPause.${key}`) });
async function load() {
    await act(async () => {
        fireEvent.click(button("checkAvailability"));
    });
    fireEvent.change(screen.getByRole("textbox", { name: t("rss.manualPause.taskId") }), {
        target: { value: "42" },
    });
    await act(async () => {
        fireEvent.click(button("preview"));
    });
}
async function confirm() {
    for (const checkbox of screen.getAllByRole("checkbox")) fireEvent.click(checkbox);
    await act(async () => {
        fireEvent.click(button("confirm"));
    });
}
beforeEach(() => {
    setLocale("zh-CN");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    enabled = true;
    rejectConfirmation = false;
    corruptPreview = false;
    outcome = { status: "recorded", result: { status: "handler_ack_and_disabled_observed" } };
    fetchMock.mockReset().mockImplementation(async (url, options) => {
        expect(options?.credentials).toBe("include");
        expect(options?.cache).toBe("no-store");
        if (url === "/api/rss/manual-pause")
            return new Response(
                JSON.stringify({ data: { enabled, scope: "whole-task", automatic: false } }),
            );
        expect(options?.method).toBe("POST");
        expect(options?.headers).toEqual({ "Content-Type": "application/json" });
        if (url === "/api/rss/manual-pause/preview") {
            expect(JSON.parse(String(options?.body))).toEqual({
                taskId: 42,
                expectedConnectionRevision: 4,
            });
            return new Response(
                JSON.stringify({
                    data: {
                        taskId: corruptPreview ? 43 : 42,
                        enabled: true,
                        connectionRevision: 4,
                        observedAt: new Date(now).toISOString(),
                        expiresAt: new Date(now + 120_000).toISOString(),
                        confirmation: token,
                        scope: "whole-task",
                        automatic: false,
                    },
                }),
            );
        }
        expect(url).toBe("/api/rss/manual-pause/confirm");
        expect(JSON.parse(String(options?.body))).toEqual({
            confirmation: token,
            confirmWholeTask: true,
            acceptGlobalSchedulerRebuild: true,
        });
        return rejectConfirmation
            ? new Response(JSON.stringify({ error: "SYNTHETIC_PRIVATE_UPSTREAM" }), { status: 503 })
            : new Response(JSON.stringify({ data: outcome }));
    });
    vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe("组件→真实API客户端→合成HTTP响应联测（不是真实NAS端到端）", () => {
    it("显式三步只发本地入口GET、预览POST和一次确认POST", async () => {
        const view = render(<RssManualPause connection={connection} />);
        expect(fetchMock).not.toHaveBeenCalled();
        await load();
        await confirm();
        expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
            "/api/rss/manual-pause",
            "/api/rss/manual-pause/preview",
            "/api/rss/manual-pause/confirm",
        ]);
        expect(screen.getByText(t("rss.manualPause.result.observedDisabled"))).toBeInTheDocument();
        expect(view.container.innerHTML).not.toContain(token);
    });
    it("关闭入口不继续请求预览或执行", async () => {
        enabled = false;
        render(<RssManualPause connection={connection} />);
        await act(async () => {
            fireEvent.click(button("checkAvailability"));
        });
        expect(button("preview")).toBeDisabled();
        expect(fetchMock).toHaveBeenCalledOnce();
    });
    it("HTTP503不反射正文、不自动重试或重新预览", async () => {
        rejectConfirmation = true;
        const view = render(<RssManualPause connection={connection} />);
        await load();
        await confirm();
        expect(screen.getByText(t("rss.manualPause.uncertain"))).toBeInTheDocument();
        expect(view.container.textContent).not.toContain("SYNTHETIC_PRIVATE");
        expect(button("preview")).toBeDisabled();
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });
    it("历史重放保留历史提示，不声称新一次动作", async () => {
        outcome = {
            status: "historical_replay",
            record: { status: "handler_ack_and_disabled_observed" },
        };
        render(<RssManualPause connection={connection} />);
        await load();
        await confirm();
        expect(screen.getByText(t("rss.manualPause.historical"))).toBeInTheDocument();
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });
    it("HTTP200但预览目标错绑时不产生确认控件", async () => {
        corruptPreview = true;
        render(<RssManualPause connection={connection} />);
        await load();
        expect(screen.getByText(t("rss.manualPause.previewFailed"))).toBeInTheDocument();
        expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });
});
