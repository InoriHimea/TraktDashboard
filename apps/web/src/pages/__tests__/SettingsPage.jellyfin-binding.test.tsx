import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserSettings } from "@trakt-dashboard/types";

const mocks = vi.hoisted(() => ({
    settings: {} as UserSettings,
    update: vi.fn(),
    users: vi.fn(),
    toast: vi.fn(),
    deleteNow: vi.fn(),
}));
vi.mock("../../hooks", () => ({
    useSettings: () => ({ data: mocks.settings, isLoading: false }),
    useUpdateSettings: () => ({ mutateAsync: mocks.update, isPending: false }),
    useSyncStatus: () => ({ data: undefined }),
    useTriggerSync: () => ({ mutate: vi.fn(), isPending: false }),
    useTriggerFullSync: () => ({ mutate: vi.fn(), isPending: false }),
    useSystemMetrics: () => ({ data: undefined }),
    useJellyfinDeleteQueue: () => ({ data: [], isLoading: false }),
    useJellyfinDeleteHistory: () => ({ data: [], isLoading: false }),
    useJellyfinDeleteExclusions: () => ({ data: [], isLoading: false }),
    useDeferJellyfinDelete: () => ({ mutate: vi.fn(), isPending: false }),
    useNeverJellyfinDelete: () => ({ mutate: vi.fn(), isPending: false }),
    useDeleteNowJellyfinDelete: () => ({ mutate: mocks.deleteNow, isPending: false }),
    useRemoveJellyfinExclusion: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("../../lib/api", () => ({
    api: {
        history: {
            export: (mediaType: string, format: string) =>
                `/api/history/export?mediaType=${mediaType}&format=${format}`,
        },
        jellyfin: { deletionUsers: mocks.users },
        backup: {
            runs: vi.fn().mockResolvedValue({ data: [] }),
            files: vi.fn().mockResolvedValue({ data: [] }),
            gdriveStatus: vi.fn().mockResolvedValue({ connected: false, configured: false }),
            onedriveStatus: vi.fn().mockResolvedValue({ connected: false, configured: false }),
            webdavStatus: vi.fn().mockResolvedValue({ connected: false }),
            s3Status: vi.fn().mockResolvedValue({ connected: false }),
            getSettings: vi.fn().mockResolvedValue({ scheduleHours: 0 }),
        },
    },
}));
vi.mock("../../lib/toast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("../../lib/theme", () => ({
    loadTheme: () => "dark",
    applyTheme: vi.fn(),
    persistTheme: vi.fn(),
}));
vi.mock("../../lib/push", () => ({
    isPushSupported: () => false,
    getExistingSubscription: vi.fn().mockResolvedValue(null),
}));
import SettingsPage from "../SettingsPage";

const A = "11111111222233334444555555555555";
const B = "aaaaaaaa222233334444555555555555";
const REV = "a".repeat(64);
const response = {
    data: [
        { id: A, name: "Account A", disabled: false },
        { id: B, name: "Account B", disabled: false },
    ],
    bindingRevision: REV,
};
function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}
async function open(interval?: number) {
    const view = render(<SettingsPage />);
    await screen.findByLabelText("显示语言");
    if (interval !== undefined) {
        fireEvent.change(screen.getByRole("spinbutton"), { target: { value: String(interval) } });
    }
    fireEvent.click(screen.getByRole("button", { name: "Jellyfin" }));
    return view;
}
beforeEach(() => {
    mocks.settings = {
        userId: 1,
        displayLanguage: "zh-CN",
        syncIntervalMinutes: 60,
        httpProxy: null,
        jellyfinUrl: "https://synthetic.invalid",
        jellyfinApiKey: "***",
        jellyfinAutoDeleteLibraryIds: ["lib1"],
        jellyfinAutoDeleteUserId: null,
        jellyfinAutoDeleteBindingAvailable: true,
        jellyfinAutoDeleteBindingRevision: REV,
        jellyfinAutoDeleteEnabled: false,
        notificationEventTypes: ["series_premiere"],
    };
    mocks.update.mockReset().mockImplementation(async (body) => {
        mocks.settings = { ...mocks.settings, ...body };
        return { data: mocks.settings };
    });
    mocks.users.mockReset().mockResolvedValue(response);
    mocks.toast.mockReset();
    mocks.deleteNow.mockReset();
    vi.stubGlobal(
        "fetch",
        vi.fn(() => {
            throw new Error("Unmocked network forbidden");
        }),
    );
});
afterEach(() => {
    try {
        expect(fetch).not.toHaveBeenCalled();
    } finally {
        vi.unstubAllGlobals();
    }
});

describe("Jellyfin binding form request lifecycle", () => {
    it("does not fetch accounts or pick one until explicitly requested", async () => {
        await open();
        expect(mocks.users).not.toHaveBeenCalled();
        expect(screen.getByRole("combobox", { name: "删除队列使用的 Jellyfin 用户" })).toHaveValue(
            "",
        );
        fireEvent.click(screen.getByRole("button", { name: "加载用户" }));
        await screen.findByRole("option", { name: /Account A/ });
        expect(screen.getByRole("combobox", { name: "删除队列使用的 Jellyfin 用户" })).toHaveValue(
            "",
        );
        expect(mocks.update).not.toHaveBeenCalled();
    });
    it("saves an explicit account with the opaque revision but keeps auto-delete off", async () => {
        await open();
        fireEvent.click(screen.getByRole("button", { name: "加载用户" }));
        await screen.findByRole("option", { name: /Account B/ });
        fireEvent.change(screen.getByRole("combobox"), { target: { value: B } });
        fireEvent.click(screen.getByRole("button", { name: "保存" }));
        await waitFor(() =>
            expect(mocks.update).toHaveBeenCalledWith(
                expect.objectContaining({
                    jellyfinAutoDeleteUserId: B,
                    jellyfinAutoDeleteBindingRevision: REV,
                    jellyfinAutoDeleteEnabled: false,
                }),
            ),
        );
    });
    it("ignores and aborts an account response after editing the connection", async () => {
        const pending = deferred<typeof response>();
        mocks.users.mockReturnValue(pending.promise);
        await open();
        fireEvent.click(screen.getByRole("button", { name: "加载用户" }));
        const signal = mocks.users.mock.calls[0]![0] as AbortSignal;
        fireEvent.change(screen.getByLabelText("服务器地址"), {
            target: { value: "https://replacement.invalid" },
        });
        expect(signal.aborted).toBe(true);
        await act(async () => pending.resolve(response));
        expect(screen.queryByRole("option", { name: /Account A/ })).not.toBeInTheDocument();
        expect(screen.getByRole("combobox")).toHaveValue("");
        expect(screen.getByRole("checkbox", { name: "启用自动删除" })).toBeDisabled();
    });
    it("does not let a slow request replace a newer user list", async () => {
        const first = deferred<typeof response>();
        mocks.users.mockReturnValueOnce(first.promise).mockResolvedValueOnce(response);
        await open();
        fireEvent.click(screen.getByRole("button", { name: "加载用户" }));
        fireEvent.change(screen.getByLabelText("服务器地址"), {
            target: { value: "https://temporary.invalid" },
        });
        fireEvent.change(screen.getByLabelText("服务器地址"), {
            target: { value: "https://synthetic.invalid" },
        });
        fireEvent.click(screen.getByRole("button", { name: "加载用户" }));
        await screen.findByRole("option", { name: /Account B/ });
        await act(async () =>
            first.resolve({
                data: [{ id: A, name: "Stale account", disabled: false }],
                bindingRevision: REV,
            }),
        );
        expect(screen.queryByRole("option", { name: /Stale account/ })).not.toBeInTheDocument();
    });
    it("rejects a list from a rotated connection despite the same URL", async () => {
        mocks.users.mockResolvedValue({ ...response, bindingRevision: "b".repeat(64) });
        await open();
        fireEvent.click(screen.getByRole("button", { name: "加载用户" }));
        expect(await screen.findByRole("alert")).toHaveTextContent("无法加载用户");
        expect(screen.queryByRole("option", { name: /Account A/ })).not.toBeInTheDocument();
    });
    it("does not restore a cleared binding from a save response", async () => {
        mocks.settings.jellyfinAutoDeleteUserId = A;
        mocks.settings.jellyfinAutoDeleteEnabled = true;
        mocks.update.mockResolvedValue({
            data: {
                ...mocks.settings,
                jellyfinUrl: "https://replacement.invalid",
                jellyfinAutoDeleteUserId: null,
                jellyfinAutoDeleteEnabled: false,
                jellyfinAutoDeleteBindingRevision: "b".repeat(64),
            },
        });
        await open();
        fireEvent.change(screen.getByLabelText("服务器地址"), {
            target: { value: "https://replacement.invalid" },
        });
        fireEvent.click(screen.getByRole("button", { name: "保存" }));
        await waitFor(() =>
            expect(mocks.update).toHaveBeenCalledWith(
                expect.objectContaining({
                    jellyfinAutoDeleteUserId: null,
                    jellyfinAutoDeleteEnabled: false,
                }),
            ),
        );
        expect(screen.getByRole("combobox")).toHaveValue("");
    });
    it("does not submit a second settings request while the first is pending", async () => {
        const pending = deferred<{ data: UserSettings }>();
        mocks.update.mockReturnValue(pending.promise);
        await open();
        fireEvent.click(screen.getByRole("button", { name: "保存" }));
        fireEvent.click(screen.getByRole("button", { name: "保存" }));
        expect(mocks.update).toHaveBeenCalledTimes(1);
        await act(async () => pending.resolve({ data: mocks.settings }));
    });
    it.each([
        [
            "account changed",
            {
                jellyfinAutoDeleteUserId: B,
                jellyfinAutoDeleteEnabled: false,
                jellyfinAutoDeleteBindingRevision: "b".repeat(64),
            },
        ],
        ["disabled with the same revision", { jellyfinAutoDeleteEnabled: false }],
        ["same-URL key rotated", { jellyfinAutoDeleteBindingRevision: "b".repeat(64) }],
        [
            "library scope changed",
            {
                jellyfinAutoDeleteLibraryIds: ["lib2"],
                jellyfinAutoDeleteBindingRevision: "b".repeat(64),
            },
        ],
    ])("does not refresh stale deletion intent when %s", async (_label, change) => {
        mocks.settings.jellyfinAutoDeleteUserId = A;
        mocks.settings.jellyfinAutoDeleteEnabled = true;
        const view = await open(90);
        mocks.settings = { ...mocks.settings, ...change };
        const current = { ...mocks.settings };
        view.rerender(<SettingsPage />);
        mocks.users.mockResolvedValue({
            ...response,
            bindingRevision: current.jellyfinAutoDeleteBindingRevision,
        });
        fireEvent.click(screen.getByRole("button", { name: "加载用户" }));
        await screen.findByRole("option", { name: /Account A/ });
        fireEvent.click(screen.getByRole("button", { name: "保存" }));
        await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
        const payload = mocks.update.mock.calls[0]![0];
        expect(payload.syncIntervalMinutes).toBe(90);
        for (const key of [
            "jellyfinUrl",
            "jellyfinApiKey",
            "jellyfinAutoDeleteLibraryIds",
            "jellyfinAutoDeleteUserId",
            "jellyfinAutoDeleteBindingRevision",
            "jellyfinAutoDeleteEnabled",
        ]) {
            expect(payload).not.toHaveProperty(key);
            expect(mocks.settings[key as keyof UserSettings]).toEqual(
                current[key as keyof UserSettings],
            );
        }
    });
    it.each([false, true])(
        "requires a fresh selection and explicit enable=%s after an external change",
        async (enable) => {
            mocks.settings.jellyfinAutoDeleteUserId = A;
            mocks.settings.jellyfinAutoDeleteEnabled = true;
            const view = await open();
            mocks.settings = {
                ...mocks.settings,
                jellyfinAutoDeleteUserId: B,
                jellyfinAutoDeleteEnabled: false,
                jellyfinAutoDeleteBindingRevision: "b".repeat(64),
            };
            view.rerender(<SettingsPage />);
            mocks.users.mockResolvedValue({ ...response, bindingRevision: "b".repeat(64) });
            fireEvent.click(screen.getByRole("button", { name: "加载用户" }));
            await screen.findByRole("option", { name: /Account A/ });
            fireEvent.change(screen.getByRole("combobox"), { target: { value: A } });
            if (enable) fireEvent.click(screen.getByRole("checkbox", { name: "启用自动删除" }));
            fireEvent.click(screen.getByRole("button", { name: "保存" }));
            await waitFor(() =>
                expect(mocks.update).toHaveBeenCalledWith(
                    expect.objectContaining({
                        jellyfinAutoDeleteUserId: A,
                        jellyfinAutoDeleteBindingRevision: "b".repeat(64),
                        jellyfinAutoDeleteEnabled: enable,
                    }),
                ),
            );
        },
    );
    it("aborts in-flight discovery when only enabled changes", async () => {
        mocks.settings.jellyfinAutoDeleteUserId = A;
        mocks.settings.jellyfinAutoDeleteEnabled = true;
        const pending = deferred<typeof response>();
        mocks.users.mockReturnValue(pending.promise);
        const view = await open();
        fireEvent.click(screen.getByRole("button", { name: "加载用户" }));
        const signal = mocks.users.mock.calls[0]![0] as AbortSignal;
        mocks.settings = { ...mocks.settings, jellyfinAutoDeleteEnabled: false };
        view.rerender(<SettingsPage />);
        await act(async () => pending.resolve(response));
        expect(signal.aborted).toBe(true);
        expect(screen.queryByRole("option", { name: /Account A/ })).not.toBeInTheDocument();
        expect(screen.getByRole("checkbox", { name: "启用自动删除" })).not.toBeChecked();
    });
    it("aborts pending user discovery on unmount", async () => {
        const pending = deferred<typeof response>();
        mocks.users.mockReturnValue(pending.promise);
        const view = await open();
        fireEvent.click(screen.getByRole("button", { name: "加载用户" }));
        const signal = mocks.users.mock.calls[0]![0] as AbortSignal;
        view.unmount();
        expect(signal.aborted).toBe(true);
        await act(async () => pending.resolve(response));
        expect(mocks.update).not.toHaveBeenCalled();
    });
});
