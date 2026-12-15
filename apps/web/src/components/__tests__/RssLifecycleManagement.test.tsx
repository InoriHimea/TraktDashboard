import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ButtonHTMLAttributes } from "react";
import type { RssLifecycleManagement as Management } from "@trakt-dashboard/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RssLifecycleManagement } from "../RssLifecycleManagement";
import { api } from "../../lib/api";
import { setLocale, t } from "../../lib/i18n";
vi.mock("../../lib/api", () => ({
    api: {
        rss: {
            getLifecycleManagement: vi.fn(),
            saveLifecyclePolicy: vi.fn(),
            checkLifecycle: vi.fn(),
        },
    },
}));
vi.mock("../ui/Button", () => ({
    Button: ({
        loading,
        variant: _variant,
        size: _size,
        ...props
    }: ButtonHTMLAttributes<HTMLButtonElement> & {
        loading?: boolean;
        variant?: string;
        size?: string;
    }) => <button {...props} disabled={props.disabled || loading} />,
}));
const rss = vi.mocked(api.rss, true),
    clients: QueryClient[] = [];
function state(enabled = false, revision = 0): Management {
    return {
        policy: {
            draftId: 12,
            enabled,
            revision,
            intervalMinutes: 60,
            mode: "dry-run",
            workerEnabled: false,
            executionAllowed: false,
            nextRunAt: null,
            lastCheckedAt: null,
            lastOutcome: null,
        },
        checks: [],
    };
}
function view() {
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    clients.push(client);
    return render(
        <QueryClientProvider client={client}>
            <RssLifecycleManagement draftId={12} />
        </QueryClientProvider>,
    );
}
const load = () => fireEvent.click(screen.getByRole("button", { name: t("rss.management.load") }));
async function loaded() {
    load();
    await screen.findByRole("checkbox", { name: t("rss.management.enabled") });
}
beforeEach(() => {
    vi.resetAllMocks();
    setLocale("zh-CN");
    rss.getLifecycleManagement.mockResolvedValue({ data: state() });
    rss.saveLifecyclePolicy.mockResolvedValue({ data: state(true, 1).policy });
    rss.checkLifecycle.mockResolvedValue({
        data: { outcome: "recorded", executionAllowed: false },
    });
});
afterEach(() => {
    cleanup();
    clients.splice(0).forEach((c) => c.clear());
    setLocale("zh-CN");
});
describe("local dry-run lifecycle policy controls", () => {
    it("does not fetch or opt in on mount", () => {
        view();
        expect(rss.getLifecycleManagement).not.toHaveBeenCalled();
        expect(rss.saveLifecyclePolicy).not.toHaveBeenCalled();
        expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
        expect(screen.getByText(t("rss.management.boundary"))).toBeInTheDocument();
    });
    it("loads default-off settings and distinguishes process configuration from NAS execution", async () => {
        view();
        await loaded();
        expect(screen.getByRole("checkbox")).not.toBeChecked();
        expect(screen.getByRole("spinbutton")).toHaveValue(60);
        expect(screen.getByRole("button", { name: t("rss.management.check") })).toBeDisabled();
        expect(screen.getByText(t("rss.management.workerOff"))).toBeInTheDocument();
        expect(screen.getByText(t("rss.management.empty"))).toBeInTheDocument();
        expect(rss.saveLifecyclePolicy).not.toHaveBeenCalled();
        expect(rss.checkLifecycle).not.toHaveBeenCalled();
    });
    it("saves an explicit local opt-in with the loaded revision and refreshes", async () => {
        view();
        await loaded();
        fireEvent.click(screen.getByRole("checkbox"));
        fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "15" } });
        rss.getLifecycleManagement.mockResolvedValue({
            data: { ...state(true, 1), policy: { ...state(true, 1).policy, intervalMinutes: 15 } },
        });
        fireEvent.submit(
            screen.getByRole("button", { name: t("rss.management.save") }).closest("form")!,
        );
        await waitFor(() =>
            expect(rss.saveLifecyclePolicy).toHaveBeenCalledWith(12, {
                enabled: true,
                intervalMinutes: 15,
                expectedRevision: 0,
            }),
        );
        await screen.findByText(t("rss.management.revision", { revision: 1 }));
        expect(screen.getByRole("checkbox")).toBeChecked();
        expect(rss.checkLifecycle).not.toHaveBeenCalled();
    });
    it("can pause local management without changing a NAS task", async () => {
        rss.getLifecycleManagement.mockResolvedValue({ data: state(true, 4) });
        view();
        await loaded();
        fireEvent.click(screen.getByRole("checkbox"));
        rss.getLifecycleManagement.mockResolvedValue({ data: state(false, 5) });
        fireEvent.submit(
            screen.getByRole("button", { name: t("rss.management.save") }).closest("form")!,
        );
        await waitFor(() =>
            expect(rss.saveLifecyclePolicy).toHaveBeenCalledWith(12, {
                enabled: false,
                intervalMinutes: 60,
                expectedRevision: 4,
            }),
        );
        await screen.findByText(t("rss.management.revision", { revision: 5 }));
        expect(screen.getByRole("button", { name: t("rss.management.check") })).toBeDisabled();
    });
    it("never saves an invalid interval", async () => {
        view();
        await loaded();
        fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "4" } });
        expect(screen.getByRole("alert")).toHaveTextContent(t("rss.management.invalidInterval"));
        fireEvent.submit(
            screen.getByRole("button", { name: t("rss.management.save") }).closest("form")!,
        );
        expect(rss.saveLifecyclePolicy).not.toHaveBeenCalled();
    });
    it("hides stale policy after a save conflict and requires explicit reload, without error leakage", async () => {
        view();
        await loaded();
        rss.saveLifecyclePolicy.mockRejectedValueOnce(
            Object.assign(new Error("private-sentinel"), { status: 409 }),
        );
        fireEvent.submit(
            screen.getByRole("button", { name: t("rss.management.save") }).closest("form")!,
        );
        expect(await screen.findByRole("alert")).toHaveTextContent(t("rss.management.failed"));
        expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
        expect(screen.queryByText(/private-sentinel/)).not.toBeInTheDocument();
        expect(rss.saveLifecyclePolicy).toHaveBeenCalledTimes(1);
        await loaded();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
    it("records only after an explicit click and shows historical error observations without an executable candidate", async () => {
        const data = state(true, 1);
        rss.getLifecycleManagement.mockResolvedValue({ data });
        view();
        await loaded();
        const next = state(true, 1);
        next.checks = [
            {
                id: 1,
                sequence: 1,
                policyRevision: 1,
                decision: "error",
                preview: null,
                errorCode: "preview-read-failed",
                trigger: "manual",
                startedAt: "2026-10-17T00:00:00.000Z",
                createdAt: "2026-10-17T00:00:01.000Z",
            },
        ];
        rss.getLifecycleManagement.mockResolvedValue({ data: next });
        fireEvent.click(screen.getByRole("button", { name: t("rss.management.check") }));
        expect(await screen.findByText(t("rss.management.readError"))).toBeInTheDocument();
        expect(rss.checkLifecycle).toHaveBeenCalledExactlyOnceWith(12);
        expect(
            screen.queryByText(t("rss.lifecycle.decision.pause-candidate")),
        ).not.toBeInTheDocument();
    });
    it("hides prior records while refreshing and on failure", async () => {
        view();
        await loaded();
        let reject!: (error: Error) => void;
        rss.getLifecycleManagement.mockImplementationOnce(
            () =>
                new Promise((_yes, no) => {
                    reject = no;
                }),
        );
        load();
        await waitFor(() => expect(screen.queryByRole("checkbox")).not.toBeInTheDocument());
        await act(async () => reject(new Error("private-history")));
        await screen.findByRole("alert");
        expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
        expect(rss.getLifecycleManagement).toHaveBeenCalledTimes(2);
    });
    it("does not call configured process settings a healthy or running NAS worker", async () => {
        const data = state(true, 1);
        data.policy.workerEnabled = true;
        rss.getLifecycleManagement.mockResolvedValue({ data });
        setLocale("en-US");
        view();
        await loaded();
        expect(screen.getByText(t("rss.management.workerConfigured"))).toBeInTheDocument();
        expect(
            screen.queryByRole("button", { name: /enable NAS|delete task|resume downloads/i }),
        ).not.toBeInTheDocument();
    });
});
