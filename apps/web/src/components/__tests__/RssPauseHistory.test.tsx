import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
    focusManager,
    onlineManager,
    QueryClient,
    QueryClientProvider,
} from "@tanstack/react-query";
import type { ButtonHTMLAttributes } from "react";
import type {
    RssPauseAction,
    RssPauseActionOutcome,
    RssPauseActionPage,
} from "@trakt-dashboard/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RssPauseHistory } from "../RssPauseHistory";
import { api } from "../../lib/api";
import { setLocale, t } from "../../lib/i18n";

vi.mock("../../lib/api", () => ({
    api: { rss: { listPauseActions: vi.fn() } },
}));
vi.mock("../ui/Button", () => ({
    Button: ({
        variant: _variant,
        ...props
    }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string }) => <button {...props} />,
}));

type Response = { data: RssPauseActionPage };
const read = vi.mocked(api.rss.listPauseActions);
const clients: QueryClient[] = [];
const createdAt = "2026-10-24T08:00:00.000Z";
const finishedAt = "2026-10-24T08:00:01.000Z";

function action(id = 40, outcome: RssPauseActionOutcome = { status: "started" }): RssPauseAction {
    return {
        id,
        remoteTaskId: 700 + id,
        outcome,
        createdAt,
        finishedAt: outcome.status === "started" ? null : finishedAt,
    };
}

function response(actions: RssPauseAction[] = [], nextCursor: number | null = null): Response {
    return {
        data: {
            actions,
            nextCursor,
            historical: true,
            remoteVerified: false,
            executionAllowed: false,
        },
    };
}

function invalidPage(fields: Record<string, unknown>) {
    return { data: { ...response([action()]).data, ...fields } };
}

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
}

function view(
    client = new QueryClient({
        defaultOptions: {
            queries: { retry: 2, retryDelay: 0, gcTime: 60_000 },
            mutations: { retry: 2, retryDelay: 0, gcTime: 60_000 },
        },
    }),
) {
    if (!clients.includes(client)) clients.push(client);
    return {
        ...render(
            <QueryClientProvider client={client}>
                <RssPauseHistory />
            </QueryClientProvider>,
        ),
        client,
    };
}

function load() {
    fireEvent.click(screen.getByRole("button", { name: t("rss.pauseHistory.load") }));
}

function refresh() {
    fireEvent.click(screen.getByRole("button", { name: t("rss.pauseHistory.refresh") }));
}

function older() {
    fireEvent.click(screen.getByRole("button", { name: t("rss.pauseHistory.older") }));
}

function recordIds() {
    return within(screen.getByRole("list", { name: t("rss.pauseHistory.records") }))
        .getAllByRole("listitem")
        .map((record) =>
            Number(
                within(record).getByText(t("rss.pauseHistory.localId")).nextElementSibling
                    ?.textContent,
            ),
        );
}

beforeEach(() => {
    vi.resetAllMocks();
    setLocale("zh-CN");
    read.mockResolvedValue(response());
});

afterEach(() => {
    cleanup();
    clients.splice(0).forEach((client) => client.clear());
    focusManager.setFocused(undefined);
    onlineManager.setOnline(true);
    setLocale("zh-CN");
});

describe("本地暂停动作历史的显式只读交互", () => {
    it("初始零请求，先展示历史边界而不是当前 NAS 状态", () => {
        view();
        expect(read).not.toHaveBeenCalled();
        expect(screen.getByText(t("rss.pauseHistory.boundary"))).toBeInTheDocument();
        expect(screen.getByText(t("rss.pauseHistory.idle"))).toBeInTheDocument();
        expect(screen.queryByRole("list")).not.toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(screen.queryByRole("status")).not.toBeInTheDocument();
        expect(screen.getAllByRole("button")).toHaveLength(1);
        expect(screen.getByRole("button", { name: "载入本地暂停历史" })).toBeEnabled();
        expect(screen.getByRole("region", { name: t("rss.pauseHistory.title") })).toHaveAttribute(
            "aria-busy",
            "false",
        );
    });

    it("首次点击才读取第一页，并以 status 与 aria-busy 标注读取过程", async () => {
        const pending = deferred<Response>();
        read.mockReturnValueOnce(pending.promise);
        view();
        load();
        await waitFor(() => expect(read).toHaveBeenCalledExactlyOnceWith());
        expect(screen.getByRole("status")).toHaveTextContent(t("rss.pauseHistory.loading"));
        expect(screen.getByRole("region", { name: t("rss.pauseHistory.title") })).toHaveAttribute(
            "aria-busy",
            "true",
        );
        expect(screen.getByRole("button", { name: t("rss.pauseHistory.refresh") })).toBeDisabled();
        await act(async () => pending.resolve(response([action()])));
        expect(await screen.findByRole("list")).toHaveAccessibleName(t("rss.pauseHistory.records"));
        expect(recordIds()).toEqual([40]);
        expect(screen.getByRole("status")).toHaveTextContent(t("rss.pauseHistory.loaded"));
        expect(screen.getByText(t("rss.pauseHistory.noFinishRecorded"))).toBeInTheDocument();
        expect(screen.getByText(createdAt)).toHaveAttribute("datetime", createdAt);
        expect(screen.getByRole("region", { name: t("rss.pauseHistory.title") })).toHaveAttribute(
            "aria-busy",
            "false",
        );
        expect(read).toHaveBeenCalledTimes(1);
    });

    it("空页只说明本地没有历史，不冒充 NAS 已停用或没有任务", async () => {
        view();
        load();
        await waitFor(() =>
            expect(screen.getByRole("status")).toHaveTextContent(t("rss.pauseHistory.empty")),
        );
        expect(screen.queryByRole("list")).not.toBeInTheDocument();
        expect(
            screen.queryByRole("button", { name: t("rss.pauseHistory.older") }),
        ).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: t("rss.pauseHistory.refresh") })).toBeEnabled();
        expect(read).toHaveBeenCalledExactlyOnceWith();
    });

    it("逐次点击才加载更早记录，刷新丢弃已累积页并从头读取", async () => {
        const pendingRefresh = deferred<Response>();
        read.mockResolvedValueOnce(response([action(40), action(39)], 39))
            .mockResolvedValueOnce(response([action(36), action(35)], 35))
            .mockResolvedValueOnce(response([action(30)]))
            .mockReturnValueOnce(pendingRefresh.promise);
        view();
        load();
        await screen.findByRole("list");
        expect(recordIds()).toEqual([40, 39]);
        expect(read).toHaveBeenCalledTimes(1);
        older();
        await waitFor(() => expect(recordIds()).toEqual([40, 39, 36, 35]));
        expect(read).toHaveBeenNthCalledWith(2, 39);
        expect(read).toHaveBeenCalledTimes(2);
        older();
        await waitFor(() => expect(recordIds()).toEqual([40, 39, 36, 35, 30]));
        expect(read).toHaveBeenNthCalledWith(3, 35);
        expect(
            screen.queryByRole("button", { name: t("rss.pauseHistory.older") }),
        ).not.toBeInTheDocument();
        refresh();
        await waitFor(() => expect(read).toHaveBeenCalledTimes(4));
        expect(read).toHaveBeenNthCalledWith(4);
        expect(screen.queryByRole("list")).not.toBeInTheDocument();
        await act(async () => pendingRefresh.resolve(response([action(45)])));
        await waitFor(() => expect(recordIds()).toEqual([45]));
        expect(read.mock.calls).toEqual([[], [39], [35], []]);
    });

    it("读取失败不沿用全局自动重试，且不会回显 provider 原始异常", async () => {
        read.mockRejectedValueOnce(new Error("provider-private-pause-error"));
        view();
        load();
        expect(await screen.findByRole("alert")).toHaveTextContent(t("rss.pauseHistory.failed"));
        expect(read).toHaveBeenCalledExactlyOnceWith();
        expect(screen.queryByText(/provider-private-pause-error/)).not.toBeInTheDocument();
        expect(screen.queryByRole("list")).not.toBeInTheDocument();
        expect(
            screen.queryByRole("button", { name: /执行|重试|解锁|删除|解除占用/ }),
        ).not.toBeInTheDocument();
        refresh();
        await waitFor(() =>
            expect(screen.getByRole("status")).toHaveTextContent(t("rss.pauseHistory.empty")),
        );
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(read.mock.calls).toEqual([[], []]);
    });

    it.each(["分页", "刷新"])("%s失败后隐藏旧记录和游标，后续只能显式从头读取", async (mode) => {
        read.mockResolvedValueOnce(response([action(40), action(39)], 39)).mockRejectedValueOnce(
            new Error("provider-private-pause-error"),
        );
        view();
        load();
        await screen.findByRole("list");
        if (mode === "分页") older();
        else refresh();
        expect(await screen.findByRole("alert")).toHaveTextContent(t("rss.pauseHistory.failed"));
        expect(screen.queryByRole("list")).not.toBeInTheDocument();
        expect(
            screen.queryByRole("button", { name: t("rss.pauseHistory.older") }),
        ).not.toBeInTheDocument();
        expect(screen.queryByText(/provider-private-pause-error/)).not.toBeInTheDocument();
        expect(read).toHaveBeenCalledTimes(2);
        refresh();
        await waitFor(() =>
            expect(screen.getByRole("status")).toHaveTextContent(t("rss.pauseHistory.empty")),
        );
        expect(read).toHaveBeenNthCalledWith(3);
    });

    it("窗口聚焦、恢复在线、查询失效与重渲染都不自动重读，卸载后不缓存历史", async () => {
        read.mockResolvedValue(response([action()]));
        const rendered = view();
        load();
        await screen.findByRole("list");
        expect(rendered.client.getMutationCache().getAll().at(0)?.options).toMatchObject({
            retry: false,
            gcTime: 0,
            networkMode: "always",
        });
        rendered.rerender(
            <QueryClientProvider client={rendered.client}>
                <RssPauseHistory />
            </QueryClientProvider>,
        );
        await act(async () => {
            focusManager.setFocused(false);
            focusManager.setFocused(true);
            onlineManager.setOnline(false);
            onlineManager.setOnline(true);
            await rendered.client.invalidateQueries({ queryKey: ["rss"] });
        });
        expect(read).toHaveBeenCalledTimes(1);
        rendered.unmount();
        await waitFor(() => expect(rendered.client.getMutationCache().getAll()).toHaveLength(0));
        view(rendered.client);
        expect(screen.queryByRole("list")).not.toBeInTheDocument();
        expect(screen.getByText(t("rss.pauseHistory.idle"))).toBeInTheDocument();
        expect(read).toHaveBeenCalledTimes(1);
    });

    it("离线时的显式读取也不排队到恢复在线后自动发送", async () => {
        onlineManager.setOnline(false);
        read.mockRejectedValueOnce(new Error("provider-private-offline-error"));
        view();
        load();
        await screen.findByRole("alert");
        expect(read).toHaveBeenCalledExactlyOnceWith();
        await act(async () => onlineManager.setOnline(true));
        expect(read).toHaveBeenCalledTimes(1);
        expect(screen.queryByText(/provider-private-offline-error/)).not.toBeInTheDocument();
    });

    it("英文文案同样强调历史观察与当前连接身份未核验", async () => {
        setLocale("en-US");
        read.mockResolvedValueOnce(
            response([action(40, { status: "disabled_observed_without_post" })]),
        );
        view();
        expect(screen.getByText(t("rss.pauseHistory.boundary"))).toHaveTextContent(
            "Historical NAS task IDs do not prove the current connection's identity",
        );
        load();
        await screen.findByRole("list");
        expect(
            screen.getByText(t("rss.pauseHistory.outcome.disabled_observed_without_post")),
        ).toHaveTextContent("Disabled was observed at the time");
        expect(screen.queryByText(/^rss\.pauseHistory\./)).not.toBeInTheDocument();
    });
});

const outcomes: RssPauseActionOutcome[] = [
    { status: "started" },
    { status: "disabled_observed_without_post" },
    { status: "handler_ack_and_disabled_observed" },
    ...[
        "PAUSE_NOT_OPTED_IN",
        "SCHEDULER_REBUILD_NOT_ACCEPTED",
        "INVALID_INPUT",
        "PRE_READ_FAILED",
        "TARGET_NOT_UNIQUE",
        "TARGET_UNSUPPORTED",
        "SNAPSHOT_MISMATCH",
    ].map((code) => ({ status: "not_attempted" as const, code })),
    { status: "uncertain", phase: "post", code: "POST_EXCEPTION" },
    { status: "uncertain", phase: "post", code: "ACK_UNACCEPTED" },
    { status: "uncertain", phase: "readback", code: "READBACK_FAILED" },
    { status: "uncertain", phase: "readback", code: "READBACK_MISMATCH" },
    { status: "uncertain", phase: "unknown", code: "ADAPTER_EXCEPTION" },
];

describe("受控结果只表达过去的本地记录", () => {
    it.each(
        outcomes.map((outcome) => ({
            name: `${outcome.status}${"phase" in outcome ? ` / ${outcome.phase}` : ""}${"code" in outcome ? ` / ${outcome.code}` : ""}`,
            outcome,
        })),
    )("显示 $name，不提供执行、重试或解除占用控件", async ({ outcome }) => {
        const record = action(40, outcome);
        read.mockResolvedValueOnce(response([record]));
        view();
        load();
        const row = within(await screen.findByRole("listitem"));
        expect(row.getByText("40")).toBeInTheDocument();
        expect(row.getByText("740")).toBeInTheDocument();
        expect(row.getByText(t("rss.pauseHistory.remoteTaskId"))).toHaveTextContent(
            "不证明当前连接身份",
        );
        expect(row.getByText(t("rss.pauseHistory.result"))).toHaveTextContent("不是当前状态");
        expect(row.getByText(t(`rss.pauseHistory.outcome.${outcome.status}`))).toBeInTheDocument();
        expect(row.getByText(createdAt)).toHaveAttribute("datetime", createdAt);
        if (record.finishedAt !== null) {
            expect(row.getByText(finishedAt)).toHaveAttribute("datetime", finishedAt);
        } else {
            expect(row.getByText(t("rss.pauseHistory.noFinishRecorded"))).toBeInTheDocument();
        }
        if ("code" in outcome) {
            expect(row.getByText(outcome.code).tagName).toBe("CODE");
        } else {
            expect(row.queryByText(t("rss.pauseHistory.code"))).not.toBeInTheDocument();
        }
        if (outcome.status === "uncertain") {
            expect(row.getByText(t(`rss.pauseHistory.phase.${outcome.phase}`))).toBeInTheDocument();
        } else {
            expect(row.queryByText(t("rss.pauseHistory.phaseLabel"))).not.toBeInTheDocument();
        }
        if (outcome.status === "started" || outcome.status === "uncertain") {
            expect(
                row.getByText(t(`rss.pauseHistory.outcome.${outcome.status}`)),
            ).toHaveTextContent("不代表已停用");
        } else if (outcome.status !== "not_attempted") {
            expect(
                row.getByText(t(`rss.pauseHistory.outcome.${outcome.status}`)),
            ).toHaveTextContent("当时");
        }
        expect(
            row.queryByText(/^(已停用|暂停成功|当前已禁用|当前已停用)$/),
        ).not.toBeInTheDocument();
        expect(row.queryByRole("button")).not.toBeInTheDocument();
        expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
        expect(screen.queryByRole("link")).not.toBeInTheDocument();
        expect(screen.getAllByRole("button")).toHaveLength(1);
        expect(screen.getByRole("button", { name: t("rss.pauseHistory.refresh") })).toBeEnabled();
        expect(read).toHaveBeenCalledExactlyOnceWith();
    });
});

const malformedResponses: [string, unknown][] = [
    ["空响应", null],
    ["空数据", { data: null }],
    ["错误包装", { error: "provider-private-pause-error" }],
    ["额外响应字段", { ...response([action()]), rawError: "provider-private-pause-error" }],
    [
        "缺少历史标记",
        { data: { actions: [], nextCursor: null, remoteVerified: false, executionAllowed: false } },
    ],
    ["非历史数据", invalidPage({ historical: false })],
    ["声称远端已核验", invalidPage({ remoteVerified: true })],
    ["声称可以执行", invalidPage({ executionAllowed: true })],
    ["未知分页字段", invalidPage({ rawError: "provider-private-pause-error" })],
    ["非数组记录", invalidPage({ actions: {} })],
    [
        "超过单页上限",
        invalidPage({ actions: Array.from({ length: 21 }, (_, index) => action(50 - index)) }),
    ],
    [
        "未知状态",
        invalidPage({
            actions: [{ ...action(), outcome: { status: "provider-private-pause-error" } }],
        }),
    ],
    [
        "未知结果代码",
        invalidPage({
            actions: [
                {
                    ...action(),
                    outcome: { status: "not_attempted", code: "provider-private-pause-error" },
                },
            ],
        }),
    ],
    [
        "未知阶段",
        invalidPage({
            actions: [
                {
                    ...action(),
                    outcome: {
                        status: "uncertain",
                        phase: "provider-private-pause-error",
                        code: "POST_EXCEPTION",
                    },
                },
            ],
        }),
    ],
    [
        "阶段代码不匹配",
        invalidPage({
            actions: [
                {
                    ...action(),
                    outcome: { status: "uncertain", phase: "post", code: "READBACK_FAILED" },
                },
            ],
        }),
    ],
    [
        "不确定代码冒充未尝试",
        invalidPage({
            actions: [
                { ...action(), outcome: { status: "not_attempted", code: "POST_EXCEPTION" } },
            ],
        }),
    ],
    [
        "成功结果夹带原始异常",
        invalidPage({
            actions: [
                {
                    ...action(),
                    outcome: {
                        status: "disabled_observed_without_post",
                        error: "provider-private-pause-error",
                    },
                },
            ],
        }),
    ],
    [
        "额外私密记录字段",
        invalidPage({ actions: [{ ...action(), claimToken: "provider-private-pause-error" }] }),
    ],
    ["无效本地 ID", invalidPage({ actions: [{ ...action(), id: 0 }] })],
    ["不安全整数 ID", invalidPage({ actions: [{ ...action(), id: Number.MAX_SAFE_INTEGER + 1 }] })],
    ["本地 ID 超出数据库整数范围", invalidPage({ actions: [{ ...action(), id: 2_147_483_648 }] })],
    [
        "任务 ID 超出数据库整数范围",
        invalidPage({ actions: [{ ...action(), remoteTaskId: 2_147_483_648 }] }),
    ],
    ["开始标记却带完成时间", invalidPage({ actions: [{ ...action(), finishedAt }] })],
    [
        "成功观察缺完成时间",
        invalidPage({
            actions: [
                { ...action(40, { status: "disabled_observed_without_post" }), finishedAt: null },
            ],
        }),
    ],
    [
        "未尝试记录缺完成时间",
        invalidPage({
            actions: [
                {
                    ...action(40, { status: "not_attempted", code: "INVALID_INPUT" }),
                    finishedAt: null,
                },
            ],
        }),
    ],
    [
        "不确定结果缺完成时间",
        invalidPage({
            actions: [
                {
                    ...action(40, { status: "uncertain", phase: "post", code: "ACK_UNACCEPTED" }),
                    finishedAt: null,
                },
            ],
        }),
    ],
    [
        "无效任务 ID",
        invalidPage({ actions: [{ ...action(), remoteTaskId: "provider-private-pause-error" }] }),
    ],
    [
        "无效记录时间",
        invalidPage({ actions: [{ ...action(), createdAt: "provider-private-pause-error" }] }),
    ],
    [
        "不存在的日历日期",
        invalidPage({ actions: [{ ...action(), createdAt: "2026-02-31T00:00:00Z" }] }),
    ],
    [
        "无效完成时间",
        invalidPage({ actions: [{ ...action(), finishedAt: "provider-private-pause-error" }] }),
    ],
    ["重复记录", invalidPage({ actions: [action(), action()] })],
    ["逆向分页顺序错误", invalidPage({ actions: [action(39), action(40)] })],
    ["字符串游标", invalidPage({ nextCursor: "40" })],
    ["游标不是本页末条", invalidPage({ nextCursor: 39 })],
    ["空页仍声称有下一页", invalidPage({ actions: [], nextCursor: 40 })],
];

describe("未知或畸形响应采用 fail-closed 展示", () => {
    it.each(malformedResponses)(
        "%s只显示通用错误，不展示部分记录或原始错误",
        async (_name, value) => {
            read.mockResolvedValueOnce(value as Response);
            view();
            load();
            expect(await screen.findByRole("alert")).toHaveTextContent(
                t("rss.pauseHistory.failed"),
            );
            expect(screen.queryByRole("list")).not.toBeInTheDocument();
            expect(screen.queryByText(/provider-private-pause-error/)).not.toBeInTheDocument();
            expect(
                screen.queryByRole("button", { name: t("rss.pauseHistory.older") }),
            ).not.toBeInTheDocument();
            expect(read).toHaveBeenCalledExactlyOnceWith();
        },
    );

    it("更早页返回游标边界内的重复记录时隐藏全部旧记录", async () => {
        read.mockResolvedValueOnce(response([action(40), action(39)], 39)).mockResolvedValueOnce(
            response([action(39)]),
        );
        view();
        load();
        await screen.findByRole("list");
        older();
        expect(await screen.findByRole("alert")).toHaveTextContent(t("rss.pauseHistory.failed"));
        expect(screen.queryByRole("list")).not.toBeInTheDocument();
        expect(read.mock.calls).toEqual([[], [39]]);
    });
});

describe("双击与刷新分页交叉请求的同步门禁", () => {
    it("同一渲染轮次连续点击首次读取也只发送一个请求", async () => {
        const pending = deferred<Response>();
        read.mockReturnValueOnce(pending.promise);
        view();
        const button = screen.getByRole("button", { name: t("rss.pauseHistory.load") });
        act(() => {
            fireEvent.click(button);
            fireEvent.click(button);
            fireEvent.click(button);
        });
        await waitFor(() => expect(read).toHaveBeenCalledExactlyOnceWith());
        await act(async () => pending.resolve(response([action()])));
        await screen.findByRole("list");
        expect(recordIds()).toEqual([40]);
        expect(read).toHaveBeenCalledTimes(1);
    });

    it.each(["先分页", "先刷新"])(
        "%s时屏蔽另一读操作及双击，旧响应不能覆盖新列表",
        async (mode) => {
            const pending = deferred<Response>();
            read.mockResolvedValueOnce(response([action(40), action(39)], 39)).mockReturnValueOnce(
                pending.promise,
            );
            view();
            load();
            await screen.findByRole("list");
            const refreshButton = screen.getByRole("button", {
                name: t("rss.pauseHistory.refresh"),
            });
            const olderButton = screen.getByRole("button", { name: t("rss.pauseHistory.older") });
            const first = mode === "先分页" ? olderButton : refreshButton;
            const second = mode === "先分页" ? refreshButton : olderButton;
            act(() => {
                fireEvent.click(first);
                fireEvent.click(second);
                fireEvent.click(first);
            });
            await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
            expect(read.mock.calls[1]).toEqual(mode === "先分页" ? [39] : []);
            expect(
                screen.getByRole("button", { name: t("rss.pauseHistory.refresh") }),
            ).toBeDisabled();
            if (mode === "先分页") {
                expect(
                    screen.getByRole("button", { name: t("rss.pauseHistory.older") }),
                ).toBeDisabled();
                await act(async () => pending.resolve(response([action(35)])));
                await waitFor(() => expect(recordIds()).toEqual([40, 39, 35]));
            } else {
                expect(screen.queryByRole("list")).not.toBeInTheDocument();
                await act(async () => pending.resolve(response([action(45)])));
                await waitFor(() => expect(recordIds()).toEqual([45]));
            }
            expect(read).toHaveBeenCalledTimes(2);
        },
    );

    it("卸载后才返回的旧读取不能影响重新挂载后的显式新读取", async () => {
        const oldRequest = deferred<Response>();
        read.mockReturnValueOnce(oldRequest.promise).mockResolvedValueOnce(response([action(99)]));
        const first = view();
        load();
        await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
        first.unmount();
        view(first.client);
        expect(screen.queryByRole("list")).not.toBeInTheDocument();
        expect(read).toHaveBeenCalledTimes(1);
        load();
        await screen.findByRole("list");
        expect(recordIds()).toEqual([99]);
        await act(async () => oldRequest.resolve(response([action(40)])));
        expect(recordIds()).toEqual([99]);
        expect(read.mock.calls).toEqual([[], []]);
    });
});
