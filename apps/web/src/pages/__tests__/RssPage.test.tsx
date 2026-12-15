import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import type { RssConnection, RssDraft, RssExtensionKey, RssTemplate } from "@trakt-dashboard/types";
import RssPage from "../RssPage";
import { api } from "../../lib/api";
import { setLocale, t } from "../../lib/i18n";

// API and shared UI are mocked: these tests never contact a NAS, provider or live credentials.
vi.mock("../../lib/api", () => ({
    api: {
        rss: {
            listTemplates: vi.fn(),
            createTemplate: vi.fn(),
            importNasTemplates: vi.fn(),
            listDrafts: vi.fn(),
            createDraft: vi.fn(),
            previewDraft: vi.fn(),
            previewLifecycle: vi.fn(),
            submitDraft: vi.fn(),
            getConnection: vi.fn(),
            saveConnection: vi.fn(),
            testConnection: vi.fn(),
            listExtensionKeys: vi.fn(),
            createExtensionKey: vi.fn(),
            revokeExtensionKey: vi.fn(),
        },
    },
}));
vi.mock("../../components/ui/Button", () => ({
    Button: ({
        children,
        loading,
        disabled,
        variant: _variant,
        color: _color,
        size: _size,
        icon: _icon,
        ...props
    }: ButtonHTMLAttributes<HTMLButtonElement> & {
        children?: ReactNode;
        loading?: boolean;
        variant?: string;
        color?: string;
        size?: string;
        icon?: ReactNode;
    }) => (
        <button {...props} disabled={disabled || loading}>
            {children}
        </button>
    ),
}));
vi.mock("../../components/ui/ConfirmDialog", () => ({
    ConfirmDialog: ({
        isOpen,
        title,
        description,
        confirmText,
        cancelText,
        onConfirm,
        onCancel,
        isLoading,
    }: {
        isOpen: boolean;
        title: string;
        description: string;
        confirmText: string;
        cancelText: string;
        onConfirm: () => void;
        onCancel: () => void;
        isLoading: boolean;
    }) =>
        isOpen ? (
            <div>
                <h3>{title}</h3>
                <p>{description}</p>
                <button onClick={onCancel} disabled={isLoading}>
                    {cancelText}
                </button>
                <button onClick={onConfirm} disabled={isLoading}>
                    {confirmText}
                </button>
            </div>
        ) : null,
}));

const rss = vi.mocked(api.rss, true);
const template: RssTemplate = {
    id: 4,
    name: "测试订阅模板",
    source: "mikan",
    createdAt: "2026-10-12T00:00:00Z",
    config: {
        parserId: 2,
        filterGroupId: null,
        downloadSettingId: null,
        interval: 17,
        proxy: false,
        savePath: "/downloads/anime",
        fansubKeywords: ["字幕组"],
        languageKeywords: ["简体"],
        qualityKeywords: ["1080p"],
        excludeKeywords: ["HEVC"],
        excludeBatch: true,
    },
};
const connection: RssConnection = {
    origin: "https://nas.example",
    hasReadToken: true,
    hasSessionCookie: true,
    allowCreateDisabled: false,
    revision: 1,
};
const extensionKey: RssExtensionKey = {
    id: 8,
    label: "测试插件",
    prefix: "rss_prefix",
    expiresAt: "2026-11-01T00:00:00Z",
    revokedAt: null,
};
function makeDraft(overrides: Partial<RssDraft> = {}): RssDraft {
    return {
        id: 10,
        templateId: 4,
        source: "mikan",
        feedUrl: "https://mikanani.me/RSS/Bangumi?bangumiId=1",
        binding: {
            tmdbId: 123,
            title: "测试作品",
            aliases: ["Test series"],
            season: 2,
            confirmSingleSeasonFeed: false,
        },
        status: "draft",
        preview: null,
        remoteTaskId: null,
        error: null,
        createdAt: "2026-10-12T00:00:00Z",
        ...overrides,
    };
}
const readyDraft = makeDraft({
    status: "ready",
    preview: {
        allowed: 1,
        rejected: 1,
        uncertain: 0,
        include: "persisted-include",
        exclude: "persisted-exclude",
        entries: [
            { title: "测试作品 S02E01 1080p", decision: "allow", reason: "匹配作品季与模板" },
            { title: "测试作品 合集", decision: "reject", reason: "合集已排除" },
        ],
    },
});
const clients: QueryClient[] = [];
function renderPage() {
    const client = new QueryClient({
        defaultOptions: {
            queries: { retry: false, gcTime: 0 },
            mutations: { retry: false, gcTime: 0 },
        },
    });
    clients.push(client);
    return render(
        <QueryClientProvider client={client}>
            <RssPage />
        </QueryClientProvider>,
    );
}
async function loaded() {
    await screen.findByRole("heading", { name: /测试订阅模板/ });
    await waitFor(() =>
        expect(screen.getByLabelText("NAS Origin")).toHaveValue("https://nas.example"),
    );
}
function fill(label: string, value: string) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
}
function submitForm(button: string) {
    fireEvent.submit(screen.getByRole("button", { name: button }).closest("form")!);
}
function fillDraft() {
    fill("RSS Feed URL", "https://mikanani.me/RSS/Bangumi?bangumiId=2");
    fill("使用模板", "4");
    fill("作品 TMDB ID", "456");
    fill("作品标题", "新作品");
}

beforeEach(() => {
    vi.resetAllMocks();
    setLocale("zh-CN");
    rss.listTemplates.mockResolvedValue({ data: [template] });
    rss.listDrafts.mockResolvedValue({ data: [makeDraft()] });
    rss.getConnection.mockResolvedValue({ data: connection });
    rss.listExtensionKeys.mockResolvedValue({ data: [extensionKey] });
    rss.createTemplate.mockResolvedValue({ data: template });
    rss.createDraft.mockResolvedValue({ data: makeDraft({ id: 11 }) });
    rss.previewDraft.mockResolvedValue({ data: readyDraft });
    rss.submitDraft.mockResolvedValue({
        data: makeDraft({ status: "created-disabled", remoteTaskId: 912 }),
    });
    rss.saveConnection.mockImplementation(async (input) => ({
        data: {
            ...connection,
            origin: input.origin,
            allowCreateDisabled: input.allowCreateDisabled,
            revision: input.expectedRevision + 1,
        },
    }));
    rss.testConnection.mockResolvedValue({
        data: { ok: true, parsers: [{ id: 2, name: "解析器甲" }], tasksCount: 3 },
    });
    rss.importNasTemplates.mockResolvedValue({ data: [template] });
    rss.createExtensionKey.mockResolvedValue({
        data: { token: "rss_restricted_test_key_only", key: extensionKey },
    });
    rss.revokeExtensionKey.mockResolvedValue({ data: { ok: true } });
});
afterEach(() => {
    cleanup();
    clients.splice(0).forEach((client) => client.clear());
    vi.unstubAllGlobals();
    setLocale("zh-CN");
});

describe("RssPage mocked Web UI", () => {
    it("offers local management preview on a created draft without NAS preview or submission", async () => {
        rss.listDrafts.mockResolvedValue({
            data: [makeDraft({ status: "created-disabled", remoteTaskId: 912 })],
        });
        rss.previewLifecycle.mockResolvedValue({
            data: {
                draftId: 10,
                evaluatedAt: "2026-10-16T12:00:00.000Z",
                decision: "blocked",
                reasons: ["sync-failed"],
                readOnly: true,
                executionAllowed: false,
                remoteVerified: false,
                freshness: "unverified",
                evidence: {
                    expectedEpisodes: null,
                    knownEpisodes: 0,
                    airedEpisodes: 0,
                    watchedEpisodes: 0,
                    lastAirDate: null,
                    bufferUntil: null,
                    resetAt: null,
                    syncStatus: "error",
                    lastSyncAt: null,
                    metadataUpdatedAt: null,
                },
            },
        });
        renderPage();
        await loaded();
        expect(rss.previewLifecycle).not.toHaveBeenCalled();
        const card = screen.getByRole("article", { name: "RSS 草稿 #10" });
        fireEvent.click(within(card).getByRole("button", { name: t("rss.lifecycle.preview") }));
        expect(
            await within(card).findByText(t("rss.lifecycle.reason.sync-failed")),
        ).toBeInTheDocument();
        expect(rss.previewLifecycle).toHaveBeenCalledExactlyOnceWith(10);
        expect(rss.previewDraft).not.toHaveBeenCalled();
        expect(rss.submitDraft).not.toHaveBeenCalled();
        expect(rss.testConnection).not.toHaveBeenCalled();
    });
    it("discards a pending result when the draft binding changes", async () => {
        let resolve!: (value: Awaited<ReturnType<typeof api.rss.previewLifecycle>>) => void;
        rss.previewLifecycle.mockImplementationOnce(
            () =>
                new Promise((yes) => {
                    resolve = yes;
                }),
        );
        renderPage();
        await loaded();
        fireEvent.click(screen.getByRole("button", { name: t("rss.lifecycle.preview") }));
        await waitFor(() => expect(rss.previewLifecycle).toHaveBeenCalledTimes(1));
        await act(async () => {
            clients[0].setQueryData(
                ["rss", "drafts"],
                [
                    makeDraft({
                        binding: {
                            ...makeDraft().binding,
                            season: 3,
                        },
                    }),
                ],
            );
        });
        await screen.findByRole("heading", { name: /第 3 季/ });
        await act(async () => {
            resolve({
                data: {
                    draftId: 10,
                    evaluatedAt: "2026-10-16T12:00:00.000Z",
                    decision: "pause-candidate",
                    reasons: [],
                    readOnly: true,
                    executionAllowed: false,
                    remoteVerified: false,
                    freshness: "unverified",
                    evidence: {
                        expectedEpisodes: 2,
                        knownEpisodes: 2,
                        airedEpisodes: 2,
                        watchedEpisodes: 2,
                        lastAirDate: null,
                        bufferUntil: null,
                        resetAt: null,
                        syncStatus: "completed",
                        lastSyncAt: null,
                        metadataUpdatedAt: null,
                    },
                },
            });
        });
        expect(screen.getByRole("heading", { name: /第 3 季/ })).toBeInTheDocument();
        expect(
            screen.queryByText(t("rss.lifecycle.decision.pause-candidate")),
        ).not.toBeInTheDocument();
        expect(rss.previewLifecycle).toHaveBeenCalledTimes(1);
    });
    it("renders local lists, the safety boundary, and off-by-default creation", async () => {
        renderPage();
        await loaded();
        expect(screen.getByRole("heading", { name: "RSS 订阅工作台" })).toBeInTheDocument();
        expect(screen.getByText(/M1 安全边界/)).toBeInTheDocument();
        expect(screen.getByText(/真实运行未验证：/)).toBeInTheDocument();
        expect(screen.getByText("本地草稿")).toBeInTheDocument();
        expect(screen.getByLabelText("允许创建 NAS 禁用任务（默认关闭）")).not.toBeChecked();
        expect(screen.getByRole("button", { name: "创建 NAS 禁用任务" })).toBeDisabled();
        expect(rss.testConnection).not.toHaveBeenCalled();
        expect(rss.importNasTemplates).not.toHaveBeenCalled();
        expect(rss.submitDraft).not.toHaveBeenCalled();
        expect(screen.queryByRole("button", { name: /启用|删除|删种/ })).not.toBeInTheDocument();
    });

    it("creates a complete template with arrays and the unchanged NAS interval", async () => {
        renderPage();
        await loaded();
        fireEvent.click(screen.getByText("新建模板"));
        fill("模板名称", "  模板 B  ");
        fill("RSS 来源", "kisssub");
        fill("解析器 ID", "3");
        fill("过滤组 ID", "7");
        fill("下载设置 ID", "9");
        fill("刷新间隔（NAS 原始单位）", "17");
        fill("保存路径", "/downloads/season2");
        fill("字幕组关键词", "字幕组甲, 字幕组乙,字幕组甲");
        fill("语言关键词", "简体，繁体");
        fill("画质关键词", "1080p");
        fill("排除关键词", "HEVC, 合集");
        fireEvent.click(screen.getByLabelText("使用代理"));
        fireEvent.click(screen.getByLabelText("排除合集 / 批量资源"));
        submitForm("保存新模板");
        await waitFor(() => expect(rss.createTemplate).toHaveBeenCalled());
        expect(rss.createTemplate.mock.calls[0][0]).toEqual({
            name: "模板 B",
            source: "kisssub",
            config: {
                parserId: 3,
                filterGroupId: 7,
                downloadSettingId: 9,
                interval: 17,
                proxy: true,
                savePath: "/downloads/season2",
                fansubKeywords: ["字幕组甲", "字幕组乙"],
                languageKeywords: ["简体", "繁体"],
                qualityKeywords: ["1080p"],
                excludeKeywords: ["HEVC", "合集"],
                excludeBatch: false,
            },
        });
        expect(rss.submitDraft).not.toHaveBeenCalled();
    });

    it("imports at most three local templates through the read-only import operation", async () => {
        renderPage();
        await loaded();
        fireEvent.click(screen.getByRole("button", { name: "从 NAS 只读导入模板" }));
        await screen.findByText("已创建 1 条本地模板；NAS 未修改。");
        expect(rss.importNasTemplates).toHaveBeenCalledTimes(1);
        expect(screen.getByText(/最多读取 3 条 NAS 任务/)).toBeInTheDocument();
        expect(rss.submitDraft).not.toHaveBeenCalled();
    });

    it("submits connection secrets once, clears them and never echoes a sensitive failure", async () => {
        rss.saveConnection.mockRejectedValue(new Error("credential SECRET_TOKEN_TEST COOKIE_TEST"));
        renderPage();
        await loaded();
        fill("只读 Token", "SECRET_TOKEN_TEST");
        fill("Session Cookie", "COOKIE_TEST");
        expect(screen.getByRole("button", { name: "只读连接测试" })).toBeDisabled();
        submitForm("保存连接配置");
        expect(screen.getByLabelText("只读 Token")).toHaveValue("");
        expect(screen.getByLabelText("Session Cookie")).toHaveValue("");
        await screen.findByRole("alert");
        expect(rss.saveConnection.mock.calls[0][0]).toEqual({
            origin: "https://nas.example",
            readToken: "SECRET_TOKEN_TEST",
            sessionCookie: "COOKIE_TEST",
            allowCreateDisabled: false,
            expectedRevision: 1,
        });
        expect(document.body.textContent).not.toContain("SECRET_TOKEN_TEST");
        expect(document.body.textContent).not.toContain("COOKIE_TEST");
        expect(rss.testConnection).not.toHaveBeenCalled();
    });

    it("keeps blank stored secrets, and tests only saved configuration without claiming execution", async () => {
        renderPage();
        await loaded();
        submitForm("保存连接配置");
        await screen.findByText("连接配置已保存，输入秘密已清空。");
        expect(rss.saveConnection.mock.calls[0][0]).toEqual({
            origin: "https://nas.example",
            allowCreateDisabled: false,
            expectedRevision: 1,
        });
        fireEvent.click(screen.getByRole("button", { name: "只读连接测试" }));
        await screen.findByText("只读连通性测试通过；下载任务运行仍未验证。");
        expect(screen.getByText("读到的 NAS 任务数：3")).toBeInTheDocument();
        expect(screen.getByText(/解析器甲 \(#2\)/)).toBeInTheDocument();
        expect(rss.submitDraft).not.toHaveBeenCalled();
        expect(rss.createDraft).not.toHaveBeenCalled();
        fill("NAS Origin", "https://other.example");
        expect(screen.getByRole("button", { name: "只读连接测试" })).toBeDisabled();
        expect(
            screen.queryByText("只读连通性测试通过；下载任务运行仍未验证。"),
        ).not.toBeInTheDocument();
    });

    it("advances the editing revision only after each successful save", async () => {
        renderPage();
        await loaded();
        submitForm("保存连接配置");
        await screen.findByText(t("rss.connectionSaved"));
        fill("NAS Origin", "https://second.example");
        submitForm("保存连接配置");
        await waitFor(() => expect(rss.saveConnection).toHaveBeenCalledTimes(2));
        expect(rss.saveConnection.mock.calls.map(([input]) => input.expectedRevision)).toEqual([
            1, 2,
        ]);
        expect(rss.saveConnection.mock.calls[1][0].origin).toBe("https://second.example");
    });

    it("does not silently rebase an edited form after a background cache update", async () => {
        renderPage();
        await loaded();
        fill("NAS Origin", "https://edited.example");
        await act(async () => {
            clients[clients.length - 1].setQueryData(["rss", "connection"], {
                ...connection,
                origin: "https://changed.example",
                revision: 9,
            });
        });
        expect(screen.getByLabelText("NAS Origin")).toHaveValue("https://edited.example");
        submitForm("保存连接配置");
        await waitFor(() => expect(rss.saveConnection).toHaveBeenCalledOnce());
        expect(rss.saveConnection.mock.calls[0][0]).toMatchObject({
            origin: "https://edited.example",
            expectedRevision: 1,
        });
    });

    it("serializes reloads and blocks saves before pending UI state has rendered", async () => {
        renderPage();
        await loaded();
        let finish!: (result: { data: RssConnection }) => void;
        rss.getConnection.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finish = resolve;
                }),
        );
        const reload = screen.getByRole("button", { name: t("rss.reloadConnection") });
        act(() => {
            fireEvent.click(reload);
            fireEvent.click(reload);
            submitForm("保存连接配置");
        });
        await waitFor(() => expect(rss.getConnection).toHaveBeenCalledTimes(2));
        expect(rss.saveConnection).not.toHaveBeenCalled();
        expect(reload).toBeDisabled();
        await act(async () => {
            finish({ data: { ...connection, revision: 8 } });
        });
        rss.saveConnection.mockRejectedValueOnce(new Error("unconfirmed-save"));
        submitForm("保存连接配置");
        await screen.findByText(t("rss.connectionReloadRequired"));
        expect(rss.saveConnection.mock.calls[0][0].expectedRevision).toBe(8);
        expect(rss.getConnection).toHaveBeenCalledTimes(2);
        expect(screen.getByRole("button", { name: "保存连接配置" })).toBeDisabled();
    });

    it("blocks duplicate submits and reload while a save is in flight", async () => {
        renderPage();
        await loaded();
        let finish!: (result: { data: RssConnection }) => void;
        rss.saveConnection.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finish = resolve;
                }),
        );
        act(() => {
            submitForm("保存连接配置");
            fireEvent.click(screen.getByRole("button", { name: t("rss.reloadConnection") }));
            submitForm("保存连接配置");
        });
        await waitFor(() => expect(rss.saveConnection).toHaveBeenCalledTimes(1));
        expect(rss.getConnection).toHaveBeenCalledTimes(1);
        await act(async () => {
            finish({ data: { ...connection, revision: 2 } });
        });
        await screen.findByText(t("rss.connectionSaved"));
        expect(screen.getByRole("button", { name: t("rss.reloadConnection") })).not.toBeDisabled();
    });

    it("keeps the original unavailable-connection guard after a background read failure", async () => {
        renderPage();
        await loaded();
        rss.getConnection.mockRejectedValueOnce(new Error("READ_FAILED"));
        await act(async () => {
            await clients[clients.length - 1].invalidateQueries({
                queryKey: ["rss", "connection"],
            });
        });
        await screen.findByText(t("rss.loadFailed"));
        expect(screen.getByRole("button", { name: "保存连接配置" })).toBeDisabled();
        submitForm("保存连接配置");
        expect(rss.saveConnection).not.toHaveBeenCalled();
    });

    it("requires successful explicit reload after a failed save and never replays secrets", async () => {
        rss.saveConnection.mockRejectedValueOnce(new Error("409 SECRET_CONFLICT"));
        renderPage();
        await loaded();
        fill("只读 Token", "NEW_SECRET");
        submitForm("保存连接配置");
        await screen.findByText(t("rss.connectionReloadRequired"));
        expect(screen.getByLabelText("只读 Token")).toHaveValue("");
        expect(screen.getByRole("button", { name: "保存连接配置" })).toBeDisabled();
        expect(screen.getByRole("button", { name: "只读连接测试" })).toBeDisabled();
        fill("NAS Origin", "https://local-edit.example");
        submitForm("保存连接配置");
        expect(rss.saveConnection).toHaveBeenCalledTimes(1);
        expect(rss.getConnection).toHaveBeenCalledTimes(1);
        expect(rss.testConnection).not.toHaveBeenCalled();
        expect(rss.submitDraft).not.toHaveBeenCalled();

        rss.getConnection.mockRejectedValueOnce(new Error("SECRET_READ_FAILURE"));
        fireEvent.click(screen.getByRole("button", { name: t("rss.reloadConnection") }));
        await screen.findByText(t("rss.loadFailed"));
        expect(screen.getByRole("button", { name: "保存连接配置" })).toBeDisabled();
        expect(document.body.textContent).not.toContain("SECRET_READ_FAILURE");

        rss.getConnection.mockResolvedValueOnce({
            data: {
                ...connection,
                origin: "https://current.example",
                revision: 7,
                hasReadToken: false,
            },
        });
        fill("只读 Token", "DISCARD_THIS_INPUT");
        fireEvent.click(screen.getByRole("button", { name: t("rss.reloadConnection") }));
        await waitFor(() =>
            expect(screen.getByLabelText("NAS Origin")).toHaveValue("https://current.example"),
        );
        expect(screen.getByLabelText("只读 Token")).toHaveValue("");
        expect(screen.queryByText(t("rss.connectionReloadRequired"))).not.toBeInTheDocument();
        submitForm("保存连接配置");
        await waitFor(() => expect(rss.saveConnection).toHaveBeenCalledTimes(2));
        expect(rss.saveConnection.mock.calls[1][0]).toEqual({
            origin: "https://current.example",
            allowCreateDisabled: false,
            expectedRevision: 7,
        });
    });

    it("creates only a draft with explicit title binding, aliases, season and optional episode range", async () => {
        renderPage();
        await loaded();
        fillDraft();
        fill("作品季", "3");
        fill("作品别名", "Alias A, 别名乙");
        fill("起始集号（可选）", "4");
        fill("结束集号（可选）", "8");
        fireEvent.click(screen.getByLabelText("确认 Feed 仅包含这一季"));
        submitForm("只创建本地草稿");
        await waitFor(() => expect(rss.createDraft).toHaveBeenCalled());
        expect(rss.createDraft.mock.calls[0][0]).toEqual({
            requestId: expect.any(String),
            feedUrl: "https://mikanani.me/RSS/Bangumi?bangumiId=2",
            templateId: 4,
            mode: "draft",
            binding: {
                tmdbId: 456,
                title: "新作品",
                aliases: ["Alias A", "别名乙"],
                season: 3,
                confirmSingleSeasonFeed: true,
                episodeStart: 4,
                episodeEnd: 8,
            },
        });
        expect(rss.submitDraft).not.toHaveBeenCalled();
    });

    it("omits optional episode bounds and retains the request id when retrying an unchanged draft", async () => {
        rss.createDraft.mockRejectedValue(new Error("offline"));
        renderPage();
        await loaded();
        fillDraft();
        submitForm("只创建本地草稿");
        await screen.findByRole("alert");
        const first = rss.createDraft.mock.calls[0][0];
        expect(first.binding.confirmSingleSeasonFeed).toBe(false);
        expect(first.binding).not.toHaveProperty("episodeStart");
        expect(first.binding).not.toHaveProperty("episodeEnd");
        submitForm("只创建本地草稿");
        await waitFor(() => expect(rss.createDraft).toHaveBeenCalledTimes(2));
        expect(rss.createDraft.mock.calls[1][0].requestId).toBe(first.requestId);
    });

    it.each(["0", "100", "1.5"])("rejects unsupported M1 season %s", async (value) => {
        renderPage();
        await loaded();
        fillDraft();
        fill("作品季", value);
        submitForm("只创建本地草稿");
        expect(screen.getByRole("alert")).toHaveTextContent("作品季必须是 1–99 的整数");
        expect(screen.getByLabelText("作品季")).toHaveAttribute("max", "99");
        expect(rss.createDraft).not.toHaveBeenCalled();
    });

    it("rejects titles longer than 120 characters", async () => {
        renderPage();
        await loaded();
        fillDraft();
        fill("作品标题", "x".repeat(121));
        submitForm("只创建本地草稿");
        expect(screen.getByRole("alert")).toHaveTextContent("最多 120 字符");
        expect(screen.getByLabelText("作品标题")).toHaveAttribute("maxlength", "120");
        expect(rss.createDraft).not.toHaveBeenCalled();
    });

    it.each([Array.from({ length: 13 }, (_, index) => `alias-${index}`).join(","), "x".repeat(81)])(
        "rejects aliases outside the 12 entries / 80 characters limits",
        async (value) => {
            renderPage();
            await loaded();
            fillDraft();
            fill("作品别名", value);
            submitForm("只创建本地草稿");
            expect(screen.getByRole("alert")).toHaveTextContent(
                "作品别名最多 12 条，每条最多 80 字符",
            );
            expect(rss.createDraft).not.toHaveBeenCalled();
        },
    );

    it.each([
        ["1", ""],
        ["", "8"],
        ["1", "201"],
        ["0", "3"],
        ["1.5", "3"],
    ])("rejects unpaired, invalid or over-200 episode range %s–%s", async (start, end) => {
        renderPage();
        await loaded();
        fillDraft();
        fill("起始集号（可选）", start);
        fill("结束集号（可选）", end);
        submitForm("只创建本地草稿");
        expect(screen.getByRole("alert")).toHaveTextContent("集号必须成对填写为正整数");
        expect(rss.createDraft).not.toHaveBeenCalled();
    });

    it("accepts the M1 title, aliases, season and 200-episode boundary values", async () => {
        renderPage();
        await loaded();
        fillDraft();
        const title = "x".repeat(120);
        const aliases = Array.from({ length: 12 }, (_, index) => String(index).padEnd(80, "x"));
        fill("作品标题", title);
        fill("作品季", "99");
        fill("作品别名", aliases.join(","));
        fill("起始集号（可选）", "1");
        fill("结束集号（可选）", "200");
        submitForm("只创建本地草稿");
        await waitFor(() => expect(rss.createDraft).toHaveBeenCalled());
        expect(rss.createDraft.mock.calls[0][0].binding).toEqual({
            tmdbId: 456,
            title,
            aliases,
            season: 99,
            confirmSingleSeasonFeed: false,
            episodeStart: 1,
            episodeEnd: 200,
        });
    });

    async function validTemplateForm() {
        renderPage();
        await loaded();
        const form = screen.getByLabelText(t("rss.templateName")).closest("form")!;
        form.closest("details")!.open = true;
        fill(t("rss.templateName"), "合法模板");
        fill(t("rss.parserId"), "1");
        fill(t("rss.interval"), "30");
        fill(t("rss.savePath"), "/downloads/anime");
        return form;
    }

    it.each([
        ["templateName", "字".repeat(81)],
        ["parserId", "0"],
        ["parserId", "1.5"],
        ["filterGroupId", "0"],
        ["downloadSettingId", "0"],
        ["interval", "0"],
        ["interval", "86401"],
        ["savePath", "/" + "x".repeat(512)],
        ["savePath", "relative/downloads"],
        ["fansub", Array.from({ length: 13 }, (_, i) => `group-${i}`).join(",")],
        ["quality", "x".repeat(81)],
    ])("rejects out-of-contract template %s before calling API", async (key, value) => {
        const form = await validTemplateForm();
        fill(t(`rss.${key}`), value);
        await act(async () => {
            fireEvent.submit(form);
        });
        expect(rss.createTemplate).not.toHaveBeenCalled();
    });

    it("does not reuse an earlier success message after an invalid template submission", async () => {
        const form = await validTemplateForm();
        await act(async () => {
            fireEvent.submit(form);
        });
        await screen.findByText(t("rss.templateCreated"));
        fill(t("rss.templateName"), "字".repeat(81));
        await act(async () => {
            fireEvent.submit(form);
        });
        expect(rss.createTemplate).toHaveBeenCalledTimes(1);
        expect(screen.queryByText(t("rss.templateCreated"))).not.toBeInTheDocument();
        expect(screen.getByRole("alert")).toBeInTheDocument();
    });

    it.each([1, 86400])(
        "accepts the actual API interval boundary %i without changing units",
        async (interval) => {
            const form = await validTemplateForm();
            fill(t("rss.templateName"), "字".repeat(80));
            fill(t("rss.interval"), String(interval));
            fill(t("rss.savePath"), "/" + "x".repeat(511));
            fireEvent.submit(form);
            await waitFor(() => expect(rss.createTemplate).toHaveBeenCalledTimes(1));
            expect(rss.createTemplate.mock.calls[0][0]).toMatchObject({
                name: "字".repeat(80),
                config: {
                    parserId: 1,
                    filterGroupId: null,
                    downloadSettingId: null,
                    interval,
                    savePath: "/" + "x".repeat(511),
                },
            });
            expect(within(form).getByLabelText(t("rss.templateName"))).toHaveAttribute(
                "maxlength",
                "80",
            );
            expect(within(form).getByLabelText(t("rss.parserId"))).toHaveAttribute("min", "1");
            expect(within(form).getByLabelText(t("rss.filterGroupId"))).toHaveAttribute("min", "1");
            expect(within(form).getByLabelText(t("rss.downloadSettingId"))).toHaveAttribute(
                "min",
                "1",
            );
            expect(within(form).getByLabelText(t("rss.interval"))).toHaveAttribute("max", "86400");
            expect(within(form).getByLabelText(t("rss.savePath"))).toHaveAttribute(
                "maxlength",
                "512",
            );
        },
    );

    it("rejects extension key labels longer than the API's 80-character limit", async () => {
        renderPage();
        await loaded();
        const label = screen.getByLabelText(t("rss.keyLabel"));
        fireEvent.change(label, { target: { value: "字".repeat(81) } });
        await act(async () => {
            fireEvent.submit(label.closest("form")!);
        });
        expect(rss.createExtensionKey).not.toHaveBeenCalled();
        expect(label).toHaveAttribute("maxlength", "80");
    });

    it.each([
        [10000, 10000],
        [9999, 10000],
    ])("rejects episode bounds above the actual API maximum %i–%i", async (start, end) => {
        renderPage();
        await loaded();
        fillDraft();
        fill(t("rss.episodeStart"), String(start));
        fill(t("rss.episodeEnd"), String(end));
        await act(async () => {
            submitForm("只创建本地草稿");
        });
        expect(rss.createDraft).not.toHaveBeenCalled();
    });

    it("changes requestId for a different same-origin feed path, but never mutates the original retry payload", async () => {
        const firstId = "12345678-1234-4123-8123-123456789abc";
        const nextId = "23456789-1234-4234-8234-123456789abc";
        vi.stubGlobal("crypto", {
            randomUUID: vi.fn().mockReturnValueOnce(firstId).mockReturnValueOnce(nextId),
        });
        rss.createDraft.mockRejectedValue(new Error("mock response lost"));
        renderPage();
        await loaded();
        fillDraft();
        fill(t("rss.feedUrl"), "https://mikanani.me/RSS/Bangumi/1?token=test-only");
        submitForm("只创建本地草稿");
        await waitFor(() => expect(rss.createDraft).toHaveBeenCalledTimes(1));
        await screen.findByRole("alert");
        fill(t("rss.feedUrl"), "https://mikanani.me/RSS/Bangumi/2?token=test-only");
        submitForm("只创建本地草稿");
        await waitFor(() => expect(rss.createDraft).toHaveBeenCalledTimes(2));
        expect(rss.createDraft.mock.calls[0][0]).toMatchObject({
            requestId: firstId,
            feedUrl: "https://mikanani.me/RSS/Bangumi/1?token=test-only",
        });
        expect(rss.createDraft.mock.calls[1][0]).toMatchObject({
            requestId: nextId,
            feedUrl: "https://mikanani.me/RSS/Bangumi/2?token=test-only",
        });
    });

    it("rejects reversed episode ranges without creating a draft", async () => {
        renderPage();
        await loaded();
        fillDraft();
        fill("起始集号（可选）", "9");
        fill("结束集号（可选）", "2");
        submitForm("只创建本地草稿");
        expect(screen.getByRole("alert")).toHaveTextContent("起始集号不能大于结束集号");
        expect(rss.createDraft).not.toHaveBeenCalled();
    });

    it("previews allow/reject/uncertain decisions and renders backend-persisted include/exclude read-only", async () => {
        const result = {
            ...readyDraft,
            preview: {
                ...readyDraft.preview!,
                uncertain: 1,
                entries: [
                    ...readyDraft.preview!.entries,
                    {
                        title: "未知作品 03",
                        decision: "uncertain" as const,
                        reason: "无法确认作品季",
                    },
                ],
            },
        };
        rss.previewDraft.mockImplementation(async () => {
            rss.listDrafts.mockResolvedValue({ data: [result] });
            return { data: result };
        });
        renderPage();
        await loaded();
        fireEvent.click(screen.getByRole("button", { name: "只读预览" }));
        await screen.findByText("待判断 · uncertain");
        expect(screen.getByText("允许 · allow")).toBeInTheDocument();
        expect(screen.getByText("拒绝 · reject")).toBeInTheDocument();
        expect(screen.getByLabelText("持久化 include 规则")).toHaveValue("persisted-include");
        expect(screen.getByLabelText("持久化 exclude 规则")).toHaveValue("persisted-exclude");
        expect(screen.getByLabelText("持久化 include 规则")).toHaveAttribute("readonly");
        expect(screen.getByRole("button", { name: "创建 NAS 禁用任务" })).toBeDisabled();
        expect(rss.previewDraft.mock.calls[0][0]).toBe(10);
        expect(rss.submitDraft).not.toHaveBeenCalled();
    });

    it("requires ConfirmDialog before disabled task creation and displays the real returned taskID", async () => {
        rss.getConnection.mockResolvedValue({ data: { ...connection, allowCreateDisabled: true } });
        rss.listDrafts.mockResolvedValue({ data: [readyDraft] });
        const created = { ...readyDraft, status: "created-disabled" as const, remoteTaskId: 912 };
        rss.submitDraft.mockImplementation(async () => {
            rss.listDrafts.mockResolvedValue({ data: [created] });
            return { data: created };
        });
        renderPage();
        await loaded();
        fireEvent.click(screen.getByRole("button", { name: "创建 NAS 禁用任务" }));
        const dialog = screen.getByRole("dialog", { name: "确认创建禁用任务" });
        expect(within(dialog).getByText(/不会启用或启动下载/)).toBeInTheDocument();
        expect(rss.submitDraft).not.toHaveBeenCalled();
        fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "创建 NAS 禁用任务" }));
        fireEvent.click(screen.getByRole("button", { name: "确认，仅创建禁用任务" }));
        await screen.findByText("912");
        expect(rss.submitDraft.mock.calls[0][0]).toBe(10);
        expect(screen.getByText("已创建 · 禁用")).toBeInTheDocument();
        expect(screen.getByText(/已创建禁用任务，未启用/)).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "创建 NAS 禁用任务" })).not.toBeInTheDocument();
    });

    it("traps keyboard focus and supports Escape without submitting", async () => {
        rss.getConnection.mockResolvedValue({ data: { ...connection, allowCreateDisabled: true } });
        rss.listDrafts.mockResolvedValue({ data: [readyDraft] });
        renderPage();
        await loaded();
        const trigger = screen.getByRole("button", { name: "创建 NAS 禁用任务" });
        trigger.focus();
        fireEvent.click(trigger);
        const dialog = screen.getByRole("dialog", { name: "确认创建禁用任务" });
        const cancel = within(dialog).getByRole("button", { name: "取消" });
        const confirm = within(dialog).getByRole("button", { name: "确认，仅创建禁用任务" });
        expect(cancel).toHaveFocus();
        fireEvent.keyDown(cancel, { key: "Tab", shiftKey: true });
        expect(confirm).toHaveFocus();
        fireEvent.keyDown(confirm, { key: "Tab" });
        expect(cancel).toHaveFocus();
        fireEvent.keyDown(dialog, { key: "Escape" });
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        expect(trigger).toHaveFocus();
        expect(rss.submitDraft).not.toHaveBeenCalled();
    });

    it("blocks duplicate creation after a lost submit response and refreshes only the local draft list", async () => {
        rss.getConnection.mockResolvedValue({ data: { ...connection, allowCreateDisabled: true } });
        rss.listDrafts.mockResolvedValue({ data: [readyDraft] });
        rss.submitDraft.mockRejectedValue(new Error("lost response SECRET_INTERNAL"));
        renderPage();
        await loaded();
        const readsBefore = rss.listDrafts.mock.calls.length;
        fireEvent.click(screen.getByRole("button", { name: "创建 NAS 禁用任务" }));
        fireEvent.click(screen.getByRole("button", { name: "确认，仅创建禁用任务" }));
        await screen.findByRole("alert");
        expect(screen.getByRole("alert")).toHaveTextContent("结果可能不确定");
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "创建 NAS 禁用任务" })).not.toBeInTheDocument();
        await waitFor(() => expect(rss.listDrafts.mock.calls.length).toBeGreaterThan(readsBefore));
        expect(rss.submitDraft).toHaveBeenCalledTimes(1);
        expect(document.body.textContent).not.toContain("SECRET_INTERNAL");
    });

    it("generates an idempotency UUID on LAN HTTP without crypto.randomUUID", async () => {
        vi.stubGlobal("crypto", {
            getRandomValues: (bytes: Uint8Array) => bytes.fill(7),
        });
        renderPage();
        await loaded();
        fillDraft();
        submitForm("只创建本地草稿");
        await waitFor(() => expect(rss.createDraft).toHaveBeenCalled());
        expect(rss.createDraft.mock.calls[0][0].requestId).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
        expect(rss.submitDraft).not.toHaveBeenCalled();
    });

    it("displays an uncertain creation without inventing a task id or offering another submission", async () => {
        rss.getConnection.mockResolvedValue({ data: { ...connection, allowCreateDisabled: true } });
        rss.listDrafts.mockResolvedValue({ data: [makeDraft({ status: "uncertain" })] });
        renderPage();
        await loaded();
        expect(screen.getByText("创建结果不确定")).toBeInTheDocument();
        expect(screen.getByText(/请只读核对，勿重复提交/)).toBeInTheDocument();
        expect(screen.queryByText("NAS taskID:")).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "创建 NAS 禁用任务" })).not.toBeInTheDocument();
        expect(rss.submitDraft).not.toHaveBeenCalled();
    });

    it("shows a restricted pairing token once, then hides it and revokes by key id", async () => {
        renderPage();
        await loaded();
        await screen.findByText("测试插件");
        fill("插件密钥名称", "浏览器插件");
        submitForm("生成受限插件密钥");
        const token = await screen.findByLabelText("受限 RSS 插件密钥");
        expect(token).toHaveValue("rss_restricted_test_key_only");
        expect(screen.getByRole("button", { name: "生成受限插件密钥" })).toBeDisabled();
        expect(rss.createExtensionKey.mock.calls[0][0]).toBe("浏览器插件");
        fireEvent.click(screen.getByRole("button", { name: "已保存，隐藏密钥" }));
        expect(screen.queryByLabelText("受限 RSS 插件密钥")).not.toBeInTheDocument();
        expect(document.body.textContent).not.toContain("rss_restricted_test_key_only");
        rss.listExtensionKeys.mockResolvedValue({
            data: [{ ...extensionKey, revokedAt: "2026-10-12T01:00:00Z" }],
        });
        fireEvent.click(screen.getByRole("button", { name: "撤销密钥" }));
        await screen.findByText("已撤销");
        expect(rss.revokeExtensionKey.mock.calls[0][0]).toBe(8);
        expect(screen.getByRole("button", { name: "撤销密钥" })).toBeDisabled();
    });

    it("does not display a JWT-shaped response as a pairing key", async () => {
        rss.createExtensionKey.mockResolvedValue({
            data: { token: "header.payload.signature", key: extensionKey },
        });
        renderPage();
        await loaded();
        fill("插件密钥名称", "插件");
        submitForm("生成受限插件密钥");
        await screen.findByRole("alert");
        expect(screen.queryByLabelText("受限 RSS 插件密钥")).not.toBeInTheDocument();
        expect(document.body.textContent).not.toContain("header.payload.signature");
    });

    it("renders RSS translations in English without changing other features", async () => {
        setLocale("en-US");
        renderPage();
        await screen.findByRole("heading", { name: "RSS workspace" });
        expect(screen.getByText(/M1 safety boundary/)).toBeInTheDocument();
        expect(
            screen.getByLabelText("Allow disabled NAS task creation (off by default)"),
        ).not.toBeChecked();
        expect(screen.getByLabelText("Refresh interval (original NAS unit)")).toBeInTheDocument();
    });

    it("shows loading errors with retry, and does not expose provider error text", async () => {
        rss.listTemplates.mockRejectedValue(new Error("SECRET_PROVIDER_MESSAGE"));
        renderPage();
        await screen.findByText("RSS 数据加载失败，请重试。");
        expect(document.body.textContent).not.toContain("SECRET_PROVIDER_MESSAGE");
        expect(screen.getByRole("button", { name: "只创建本地草稿" })).toBeDisabled();
        expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
    });
});

describe("RSS request contract with mocked fetch", () => {
    it("reuses request credentials, paths and the {data:T} envelope for every RSS method", async () => {
        const { api: realApi } =
            await vi.importActual<typeof import("../../lib/api")>("../../lib/api");
        const envelope = { data: { test: true } };
        const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => envelope });
        vi.stubGlobal("fetch", fetchMock);
        const templateInput = {
            name: template.name,
            source: template.source,
            config: template.config,
        };
        const draftInput = {
            requestId: "test-only-request",
            feedUrl: makeDraft().feedUrl,
            templateId: 4,
            binding: makeDraft().binding,
            mode: "draft" as const,
        };
        const connectionInput = {
            origin: "https://nas.example",
            readToken: "TEST_ONLY_TOKEN",
            sessionCookie: "TEST_ONLY_COOKIE",
            allowCreateDisabled: false,
            expectedRevision: 1,
        };
        const cases: [() => Promise<unknown>, string, string, unknown?][] = [
            [() => realApi.rss.listTemplates(), "/rss/templates", "GET"],
            [
                () => realApi.rss.createTemplate(templateInput),
                "/rss/templates",
                "POST",
                templateInput,
            ],
            [() => realApi.rss.importNasTemplates(), "/rss/templates/import-nas", "POST"],
            [() => realApi.rss.listDrafts(), "/rss/drafts", "GET"],
            [() => realApi.rss.createDraft(draftInput), "/rss/drafts", "POST", draftInput],
            [() => realApi.rss.previewDraft(10), "/rss/drafts/10/preview", "POST"],
            [() => realApi.rss.submitDraft(10), "/rss/drafts/10/submit", "POST"],
            [() => realApi.rss.getConnection(), "/rss/connection", "GET"],
            [
                () => realApi.rss.saveConnection(connectionInput),
                "/rss/connection",
                "PUT",
                connectionInput,
            ],
            [() => realApi.rss.testConnection(), "/rss/connection/test", "POST"],
            [() => realApi.rss.listPauseActions(), "/rss/pause-actions", "GET"],
            [() => realApi.rss.listPauseActions(123), "/rss/pause-actions?beforeId=123", "GET"],
            [() => realApi.rss.listExtensionKeys(), "/rss/extension-keys", "GET"],
            [
                () => realApi.rss.createExtensionKey("plugin"),
                "/rss/extension-keys",
                "POST",
                { label: "plugin" },
            ],
            [() => realApi.rss.revokeExtensionKey(8), "/rss/extension-keys/8/revoke", "POST"],
        ];
        for (const [call, path, method, body] of cases) {
            fetchMock.mockClear();
            await expect(call()).resolves.toEqual(envelope);
            expect(fetchMock).toHaveBeenCalledTimes(1);
            const [url, options] = fetchMock.mock.calls[0];
            expect(url).toBe(`/api${path}`);
            expect(options.credentials).toBe("include");
            if (path.startsWith("/rss/pause-actions")) expect(options.cache).toBe("no-store");
            expect(options.method ?? "GET").toBe(method);
            expect(options.body).toBe(body === undefined ? undefined : JSON.stringify(body));
            expect(options.headers).toEqual(
                method === "GET" ? {} : { "Content-Type": "application/json" },
            );
        }
    });
});
