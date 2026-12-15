import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ButtonHTMLAttributes } from "react";
import type { RssLifecyclePreview as Preview } from "@trakt-dashboard/types";
import { RssLifecyclePreview } from "../RssLifecyclePreview";
import { api } from "../../lib/api";
import { setLocale, t } from "../../lib/i18n";

vi.mock("../../lib/api", () => ({ api: { rss: { previewLifecycle: vi.fn() } } }));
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
const preview = vi.mocked(api.rss.previewLifecycle);
const clients: QueryClient[] = [];
const value = (overrides: Partial<Preview> = {}): Preview => ({
    draftId: 12,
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
        lastAirDate: "2026-10-08T12:00:00.000Z",
        bufferUntil: "2026-10-15T12:00:00.000Z",
        resetAt: null,
        syncStatus: "completed",
        lastSyncAt: "2026-10-15T12:00:00.000Z",
        metadataUpdatedAt: "2026-10-15T12:00:00.000Z",
    },
    ...overrides,
});
function view(id = 12) {
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    clients.push(client);
    return render(
        <QueryClientProvider client={client}>
            <RssLifecyclePreview key={id} draftId={id} />
        </QueryClientProvider>,
    );
}
const click = () =>
    fireEvent.click(screen.getByRole("button", { name: t("rss.lifecycle.preview") }));
beforeEach(() => {
    vi.resetAllMocks();
    setLocale("zh-CN");
    preview.mockResolvedValue({ data: value() });
});
afterEach(() => {
    cleanup();
    clients.splice(0).forEach((client) => client.clear());
    setLocale("zh-CN");
});

describe("on-demand RSS season management preview", () => {
    it("does not load on mount or offer any execution controls", () => {
        view();
        expect(preview).not.toHaveBeenCalled();
        expect(screen.getByText(t("rss.lifecycle.boundary"))).toBeInTheDocument();
        expect(screen.getAllByRole("button")).toHaveLength(1);
        expect(
            screen.queryByText(t("rss.lifecycle.decision.pause-candidate")),
        ).not.toBeInTheDocument();
    });
    it("shows local-only coverage, dates and unverified remote state after an explicit click", async () => {
        view();
        click();
        expect(
            await screen.findByText(t("rss.lifecycle.decision.pause-candidate")),
        ).toBeInTheDocument();
        expect(preview).toHaveBeenCalledExactlyOnceWith(12);
        expect(screen.getByText(t("rss.lifecycle.unverified"))).toBeInTheDocument();
        expect(
            screen.getByText(
                t("rss.lifecycle.coverage", { expected: 2, known: 2, aired: 2, watched: 2 }),
            ),
        ).toBeInTheDocument();
        expect(screen.getByText(t("rss.lifecycle.bufferHint"))).toBeInTheDocument();
        expect(screen.getAllByRole("button")).toHaveLength(1);
        expect(
            screen.queryByRole("button", { name: /启用|删除|暂停订阅/ }),
        ).not.toBeInTheDocument();
    });
    it.each([
        ["keep", ["not-fully-watched", "buffer-active"]],
        ["blocked", ["sync-failed", "protected", "delete-queued"]],
    ] as const)("renders %s and all reasons without a false success", async (decision, reasons) => {
        preview.mockResolvedValue({ data: value({ decision, reasons: [...reasons] }) });
        view();
        click();
        expect(
            await screen.findByText(t(`rss.lifecycle.decision.${decision}`)),
        ).toBeInTheDocument();
        for (const reason of reasons)
            expect(screen.getByText(t(`rss.lifecycle.reason.${reason}`))).toBeInTheDocument();
        expect(
            screen.queryByText(t("rss.lifecycle.decision.pause-candidate")),
        ).not.toBeInTheDocument();
    });
    it("hides the previous candidate while refreshing and after a failed refresh", async () => {
        view();
        click();
        await screen.findByText(t("rss.lifecycle.decision.pause-candidate"));
        let reject!: (error: Error) => void;
        preview.mockImplementationOnce(
            () =>
                new Promise((_resolve, no) => {
                    reject = no;
                }),
        );
        click();
        await waitFor(() =>
            expect(
                screen.queryByText(t("rss.lifecycle.decision.pause-candidate")),
            ).not.toBeInTheDocument(),
        );
        expect(screen.getByRole("button")).toBeDisabled();
        await act(async () => reject(new Error("private-feed-and-credential-sentinel")));
        expect(await screen.findByRole("alert")).toHaveTextContent(t("rss.lifecycle.failed"));
        expect(screen.queryByText(/private-feed-and-credential/)).not.toBeInTheDocument();
        expect(
            screen.queryByText(t("rss.lifecycle.decision.pause-candidate")),
        ).not.toBeInTheDocument();
        expect(preview).toHaveBeenCalledTimes(2);
    });
    it("allows an explicit retry but does not retry a failed preview automatically", async () => {
        preview.mockRejectedValueOnce(new Error("fixture"));
        view();
        click();
        await screen.findByRole("alert");
        expect(preview).toHaveBeenCalledTimes(1);
        click();
        await screen.findByText(t("rss.lifecycle.decision.pause-candidate"));
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(preview).toHaveBeenCalledTimes(2);
    });
    it("renders unknown evidence rather than fabricating timestamps or a denominator", async () => {
        const data = value({ decision: "blocked", reasons: ["season-missing"] });
        data.evidence = {
            ...data.evidence,
            expectedEpisodes: null,
            lastAirDate: null,
            bufferUntil: null,
            lastSyncAt: null,
            metadataUpdatedAt: null,
        };
        preview.mockResolvedValue({ data });
        view();
        click();
        await screen.findByText(t("rss.lifecycle.decision.blocked"));
        expect(screen.getAllByText(t("rss.lifecycle.unknown"))).toHaveLength(5);
        expect(
            screen.getByText(
                t("rss.lifecycle.coverage", { expected: "—", known: 2, aired: 2, watched: 2 }),
            ),
        ).toBeInTheDocument();
    });
    it("provides the same non-execution boundary in English", async () => {
        setLocale("en-US");
        view();
        click();
        await screen.findByText(t("rss.lifecycle.decision.pause-candidate"));
        expect(screen.getByText(t("rss.lifecycle.unverified"))).toBeInTheDocument();
        expect(screen.getByText(t("rss.lifecycle.bufferHint"))).toBeInTheDocument();
        expect(screen.getAllByRole("button")).toHaveLength(1);
    });
});
