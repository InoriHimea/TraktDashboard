import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ButtonHTMLAttributes } from "react";
import type {
    RssConnection,
    RssManualPausePreview,
    RssManualPauseResult,
} from "@trakt-dashboard/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RssManualPause } from "../RssManualPause";
import { api } from "../../lib/api";
import { setLocale, t } from "../../lib/i18n";

vi.mock("../../lib/api", () => ({
    api: {
        rss: {
            getManualPauseAvailability: vi.fn(),
            previewManualPause: vi.fn(),
            confirmManualPause: vi.fn(),
        },
    },
}));
vi.mock("../ui/Button", () => ({
    Button: ({
        variant: _variant,
        loading: _loading,
        ...props
    }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; loading?: boolean }) => (
        <button {...props} />
    ),
}));
const available = vi.mocked(api.rss.getManualPauseAvailability);
const read = vi.mocked(api.rss.previewManualPause);
const send = vi.mocked(api.rss.confirmManualPause);
const now = Date.parse("2026-10-29T00:00:00Z");
const token = `v1:${"a".repeat(24)}:bb:${"c".repeat(32)}`;
const connection: RssConnection = {
    origin: "https://nas.example.test",
    hasReadToken: false,
    hasSessionCookie: true,
    allowCreateDisabled: false,
    revision: 4,
};
const preview = (extra: Partial<RssManualPausePreview> = {}): RssManualPausePreview => ({
    taskId: 42,
    enabled: true,
    connectionRevision: 4,
    observedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 120_000).toISOString(),
    confirmation: token,
    scope: "whole-task",
    automatic: false,
    ...extra,
});
function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
}
const button = (key: string) => screen.getByRole("button", { name: t(`rss.manualPause.${key}`) });
const taskInput = () => screen.getByRole("textbox", { name: t("rss.manualPause.taskId") });
async function clickAvailability() {
    await act(async () => {
        fireEvent.click(button("checkAvailability"));
    });
}
async function load() {
    await clickAvailability();
    fireEvent.change(taskInput(), { target: { value: "42" } });
    await act(async () => {
        fireEvent.click(button("preview"));
    });
}
function acceptBoth() {
    fireEvent.click(
        screen.getByRole("checkbox", { name: t("rss.manualPause.confirmWholeTask", { id: 42 }) }),
    );
    fireEvent.click(screen.getByRole("checkbox", { name: t("rss.manualPause.confirmScheduler") }));
}
beforeEach(() => {
    vi.resetAllMocks();
    setLocale("zh-CN");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    available.mockResolvedValue({ data: { enabled: true, scope: "whole-task", automatic: false } });
    read.mockResolvedValue({ data: preview() });
    send.mockResolvedValue({
        data: { status: "recorded", result: { status: "handler_ack_and_disabled_observed" } },
    });
});
afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    setLocale("zh-CN");
});

describe("人工暂停的明确交互", () => {
    it("初始零请求，不自动读取NAS或开启服务端开关", () => {
        render(<RssManualPause connection={connection} />);
        expect(available).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        expect(taskInput()).toBeDisabled();
        expect(button("preview")).toBeDisabled();
        expect(screen.getByText(t("rss.manualPause.boundary"))).toBeInTheDocument();
    });
    it("首次载入连接不是旧确认失效，不产生额外告警", () => {
        const view = render(<RssManualPause connection={undefined} connectionRefreshing />);
        view.rerender(<RssManualPause connection={connection} />);
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(available).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
    });
    it("入口默认关闭时只检查本地状态", async () => {
        available.mockResolvedValueOnce({
            data: { enabled: false, scope: "whole-task", automatic: false },
        });
        render(<RssManualPause connection={connection} />);
        await clickAvailability();
        expect(screen.getByText(t("rss.manualPause.disabled"))).toBeInTheDocument();
        expect(taskInput()).toBeDisabled();
        expect(read).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
    });
    it.each([
        undefined,
        { ...connection, hasSessionCookie: false },
        { ...connection, revision: -1 },
    ])("连接缺失或无效时不请求任务 %s", async (value) => {
        render(<RssManualPause connection={value} />);
        await clickAvailability();
        expect(button("preview")).toBeDisabled();
        expect(read).not.toHaveBeenCalled();
    });
    it.each(["", "0", "-1", "01", "1.5", "1e2", " 42", "2147483648", "NaN"])(
        "拒绝任务编号 %s，不调用预览API",
        async (value) => {
            render(<RssManualPause connection={connection} />);
            await clickAvailability();
            fireEvent.change(taskInput(), { target: { value } });
            await act(async () => {
                fireEvent.click(button("preview"));
            });
            expect(screen.getByText(t("rss.manualPause.invalidTask"))).toBeInTheDocument();
            expect(taskInput()).toHaveAttribute("aria-invalid", "true");
            expect(taskInput()).toHaveFocus();
            expect(read).not.toHaveBeenCalled();
        },
    );
    it("绑定预览的连接版本，两项确认都勾选后才发送", async () => {
        render(<RssManualPause connection={connection} />);
        await load();
        expect(read).toHaveBeenCalledExactlyOnceWith({ taskId: 42, expectedConnectionRevision: 4 });
        expect(
            screen.getByRole("heading", { name: t("rss.manualPause.previewTitle", { id: 42 }) }),
        ).toHaveFocus();
        expect(button("confirm")).toBeDisabled();
        fireEvent.click(screen.getAllByRole("checkbox")[0]);
        expect(button("confirm")).toBeDisabled();
        fireEvent.click(screen.getAllByRole("checkbox")[1]);
        expect(button("confirm")).toBeEnabled();
        await act(async () => {
            fireEvent.click(button("confirm"));
        });
        expect(send).toHaveBeenCalledExactlyOnceWith({
            confirmation: token,
            confirmWholeTask: true,
            acceptGlobalSchedulerRebuild: true,
        });
        expect(screen.getByText(t("rss.manualPause.result.observedDisabled"))).toBeInTheDocument();
        expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
        expect(screen.getByRole("status")).toHaveFocus();
    });
    it("已停用只显示观察，不生成确认或执行控件", async () => {
        read.mockResolvedValueOnce({
            data: preview({ enabled: false, confirmation: null, expiresAt: null }),
        });
        render(<RssManualPause connection={connection} />);
        await load();
        expect(screen.getByText(t("rss.manualPause.alreadyDisabled"))).toBeInTheDocument();
        expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
        expect(send).not.toHaveBeenCalled();
    });
    it("双击预览只发送一次，读取期间输入不可改变", async () => {
        const pending = deferred<{ data: RssManualPausePreview }>();
        read.mockReturnValueOnce(pending.promise);
        render(<RssManualPause connection={connection} />);
        await clickAvailability();
        fireEvent.change(taskInput(), { target: { value: "42" } });
        const control = button("preview");
        await act(async () => {
            control.click();
            control.click();
        });
        expect(read).toHaveBeenCalledOnce();
        expect(taskInput()).toBeDisabled();
        await act(async () => {
            pending.resolve({ data: preview() });
        });
    });
    it("双击确认只发送一次，未收到响应前不报成功", async () => {
        const pending = deferred<{ data: RssManualPauseResult }>();
        send.mockReturnValueOnce(pending.promise);
        render(<RssManualPause connection={connection} />);
        await load();
        acceptBoth();
        const control = button("confirm");
        await act(async () => {
            control.click();
            control.click();
        });
        expect(send).toHaveBeenCalledOnce();
        expect(screen.getByText(t("rss.manualPause.busy.confirm"))).toBeInTheDocument();
        expect(
            screen.queryByText(t("rss.manualPause.result.observedDisabled")),
        ).not.toBeInTheDocument();
        expect(button("preview")).toBeDisabled();
        await act(async () => {
            pending.resolve({
                data: {
                    status: "recorded",
                    result: { status: "handler_ack_and_disabled_observed" },
                },
            });
        });
    });
    it("取消清除确认并把焦点还给编号输入", async () => {
        render(<RssManualPause connection={connection} />);
        await load();
        acceptBoth();
        fireEvent.click(screen.getByRole("button", { name: t("rss.cancel") }));
        expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
        expect(taskInput()).toHaveFocus();
        expect(send).not.toHaveBeenCalled();
    });
    it("修改任务编号立即作废旧确认", async () => {
        render(<RssManualPause connection={connection} />);
        await load();
        acceptBoth();
        fireEvent.change(taskInput(), { target: { value: "43" } });
        expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
        expect(send).not.toHaveBeenCalled();
    });
    it.each([-1, 120_000])("点击时再次核对时间偏移 %s，不依赖计时器及时触发", async (offset) => {
        render(<RssManualPause connection={connection} />);
        await load();
        acceptBoth();
        vi.setSystemTime(now + offset);
        await act(async () => {
            fireEvent.click(button("confirm"));
        });
        expect(screen.getByText(t("rss.manualPause.expired"))).toBeInTheDocument();
        expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
        expect(send).not.toHaveBeenCalled();
    });
    it("到期自动清除确认，但不发起新的预览请求", async () => {
        vi.useRealTimers();
        vi.useFakeTimers();
        vi.setSystemTime(now);
        render(<RssManualPause connection={connection} />);
        await load();
        acceptBoth();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(120_000);
        });
        expect(screen.getByText(t("rss.manualPause.expired"))).toBeInTheDocument();
        expect(read).toHaveBeenCalledOnce();
        expect(send).not.toHaveBeenCalled();
    });
    it("在期限内已提交的请求不会因到期丢失读回结果", async () => {
        vi.useRealTimers();
        vi.useFakeTimers();
        vi.setSystemTime(now);
        const pending = deferred<{ data: RssManualPauseResult }>();
        send.mockReturnValueOnce(pending.promise);
        render(<RssManualPause connection={connection} />);
        await load();
        acceptBoth();
        await act(async () => {
            fireEvent.click(button("confirm"));
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(120_001);
        });
        await act(async () => {
            pending.resolve({
                data: {
                    status: "recorded",
                    result: { status: "handler_ack_and_disabled_observed" },
                },
            });
        });
        expect(screen.getByText(t("rss.manualPause.result.observedDisabled"))).toBeInTheDocument();
        expect(screen.queryByText(t("rss.manualPause.expired"))).not.toBeInTheDocument();
        expect(send).toHaveBeenCalledOnce();
    });
    it.each(["revision", "origin", "reload", "missing"])("连接%s变化不能复用确认", async (kind) => {
        const view = render(<RssManualPause connection={connection} />);
        await load();
        acceptBoth();
        const next =
            kind === "missing"
                ? undefined
                : {
                      ...connection,
                      ...(kind === "revision"
                          ? { revision: 5 }
                          : kind === "origin"
                            ? { origin: "https://other.example.test" }
                            : {}),
                  };
        view.rerender(
            <RssManualPause connection={next} connectionRefreshing={kind === "reload"} />,
        );
        expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
        expect(send).not.toHaveBeenCalled();
    });
    it("忽略连接变化前发起的迟到预览", async () => {
        const pending = deferred<{ data: RssManualPausePreview }>();
        read.mockReturnValueOnce(pending.promise);
        const view = render(<RssManualPause connection={connection} />);
        await load();
        view.rerender(<RssManualPause connection={{ ...connection, revision: 5 }} />);
        await act(async () => {
            pending.resolve({ data: preview() });
        });
        expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
        expect(send).not.toHaveBeenCalled();
    });
    it("执行中连接变化保留不确定提示，不用迟到成功覆盖", async () => {
        const pending = deferred<{ data: RssManualPauseResult }>();
        send.mockReturnValueOnce(pending.promise);
        const view = render(<RssManualPause connection={connection} />);
        await load();
        acceptBoth();
        await act(async () => {
            fireEvent.click(button("confirm"));
        });
        view.rerender(<RssManualPause connection={{ ...connection, revision: 5 }} />);
        await act(async () => {
            pending.resolve({
                data: {
                    status: "recorded",
                    result: { status: "handler_ack_and_disabled_observed" },
                },
            });
        });
        expect(screen.getByText(t("rss.manualPause.uncertain"))).toBeInTheDocument();
        expect(
            screen.queryByText(t("rss.manualPause.result.observedDisabled")),
        ).not.toBeInTheDocument();
        expect(button("preview")).toBeDisabled();
    });
    it("后台聚焦、联网事件不自动刷新或重复提交", async () => {
        render(<RssManualPause connection={connection} />);
        await load();
        acceptBoth();
        await act(async () => {
            window.dispatchEvent(new Event("focus"));
            window.dispatchEvent(new Event("online"));
        });
        expect(available).toHaveBeenCalledOnce();
        expect(read).toHaveBeenCalledOnce();
        expect(send).not.toHaveBeenCalled();
    });
    it("不会把加密确认写入DOM或浏览器存储", async () => {
        const storage = vi.spyOn(Storage.prototype, "setItem");
        const view = render(<RssManualPause connection={connection} />);
        await load();
        acceptBoth();
        expect(view.container.innerHTML).not.toContain(token);
        await act(async () => {
            fireEvent.click(button("confirm"));
        });
        expect(storage).not.toHaveBeenCalled();
    });
    it("卸载时丢弃迟到响应，重新进入不自动重做", async () => {
        const pending = deferred<{ data: RssManualPausePreview }>();
        read.mockReturnValueOnce(pending.promise);
        const view = render(<RssManualPause connection={connection} />);
        await load();
        view.unmount();
        await act(async () => {
            pending.resolve({ data: preview() });
        });
        render(<RssManualPause connection={connection} />);
        expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
        expect(available).toHaveBeenCalledOnce();
        expect(read).toHaveBeenCalledOnce();
    });
});

describe("失败、历史和未决结果不能冒充实时成功", () => {
    it("入口读取失败不显示服务器原始错误", async () => {
        available.mockRejectedValueOnce(new Error("SYNTHETIC_PRIVATE_ERROR"));
        const view = render(<RssManualPause connection={connection} />);
        await clickAvailability();
        expect(screen.getByText(t("rss.manualPause.availabilityFailed"))).toBeInTheDocument();
        expect(view.container.textContent).not.toContain("SYNTHETIC_PRIVATE");
        expect(read).not.toHaveBeenCalled();
    });
    it("预览失败清除旧确认且不自动重试", async () => {
        render(<RssManualPause connection={connection} />);
        await load();
        acceptBoth();
        read.mockRejectedValueOnce(new Error("SYNTHETIC_PRIVATE_FEED"));
        await act(async () => {
            fireEvent.click(button("preview"));
        });
        expect(screen.getByText(t("rss.manualPause.previewFailed"))).toBeInTheDocument();
        expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
        expect(read).toHaveBeenCalledTimes(2);
        expect(send).not.toHaveBeenCalled();
    });
    it.each([
        { taskId: 43 },
        { connectionRevision: 5 },
        { automatic: true },
        { confirmation: "plaintext" },
        { expiresAt: new Date(now + 120_001).toISOString() },
        { privateFeed: "SYNTHETIC_PRIVATE_FEED" },
    ])("畸形预览%#不展示部分可执行确认", async (extra) => {
        read.mockResolvedValueOnce({ data: { ...preview(), ...extra } } as never);
        const view = render(<RssManualPause connection={connection} />);
        await load();
        expect(screen.getByText(t("rss.manualPause.previewFailed"))).toBeInTheDocument();
        expect(view.container.textContent).not.toContain("SYNTHETIC_PRIVATE");
        expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    });
    it("执行网络失败保留不确定提示，禁用本页再次操作", async () => {
        send.mockRejectedValueOnce(new Error("SYNTHETIC_PRIVATE_COOKIE"));
        const view = render(<RssManualPause connection={connection} />);
        await load();
        acceptBoth();
        await act(async () => {
            fireEvent.click(button("confirm"));
        });
        expect(screen.getByText(t("rss.manualPause.uncertain"))).toBeInTheDocument();
        expect(button("preview")).toBeDisabled();
        expect(button("checkAvailability")).toBeDisabled();
        expect(view.container.textContent).not.toContain("SYNTHETIC_PRIVATE");
        expect(send).toHaveBeenCalledOnce();
        expect(screen.getByRole("link", { name: t("rss.manualPause.history") })).toHaveAttribute(
            "href",
            "#rss-pause-history",
        );
    });
    it.each([
        { status: "storage_uncertain", phase: "claim" },
        {
            status: "recorded",
            result: { status: "uncertain", phase: "post", code: "POST_EXCEPTION" },
        },
        { status: "historical_replay", record: { status: "started" } },
        { status: "not_started", code: "TARGET_HELD" },
    ])("未决结果%#禁止重新预览来换key", async (result) => {
        send.mockResolvedValueOnce({ data: result } as never);
        render(<RssManualPause connection={connection} />);
        await load();
        acceptBoth();
        await act(async () => {
            fireEvent.click(button("confirm"));
        });
        expect(button("preview")).toBeDisabled();
        expect(screen.getByRole("alert")).toBeInTheDocument();
        expect(send).toHaveBeenCalledOnce();
    });
    it("历史成功明确标为历史，不声称本次又执行了暂停", async () => {
        send.mockResolvedValueOnce({
            data: {
                status: "historical_replay",
                record: { status: "handler_ack_and_disabled_observed" },
            },
        });
        render(<RssManualPause connection={connection} />);
        await load();
        acceptBoth();
        await act(async () => {
            fireEvent.click(button("confirm"));
        });
        expect(screen.getByText(t("rss.manualPause.historical"))).toBeInTheDocument();
        expect(send).toHaveBeenCalledOnce();
        expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    });
    it("服务端写前过期显示未执行，不显示成功", async () => {
        send.mockResolvedValueOnce({
            data: {
                status: "recorded",
                result: { status: "not_attempted", code: "PAUSE_NOT_OPTED_IN" },
            },
        });
        render(<RssManualPause connection={connection} />);
        await load();
        acceptBoth();
        await act(async () => {
            fireEvent.click(button("confirm"));
        });
        expect(screen.getByText(t("rss.manualPause.result.expired"))).toBeInTheDocument();
        expect(
            screen.queryByText(t("rss.manualPause.result.observedDisabled")),
        ).not.toBeInTheDocument();
    });
    it("未知成功形状按结果不确定处理", async () => {
        send.mockResolvedValueOnce({
            data: { status: "success", raw: "SYNTHETIC_PRIVATE" },
        } as never);
        render(<RssManualPause connection={connection} />);
        await load();
        acceptBoth();
        await act(async () => {
            fireEvent.click(button("confirm"));
        });
        expect(screen.getByText(t("rss.manualPause.uncertain"))).toBeInTheDocument();
        expect(button("preview")).toBeDisabled();
    });
    it("英文入口也使用完整译文与明确的确认标签", async () => {
        setLocale("en-US");
        render(<RssManualPause connection={connection} />);
        await load();
        expect(
            screen.getByRole("region", {
                name: "Pause a whole task manually (confirmation required)",
            }),
        ).toBeInTheDocument();
        expect(screen.getAllByRole("checkbox")).toHaveLength(2);
        expect(button("confirm")).toBeDisabled();
    });
});
