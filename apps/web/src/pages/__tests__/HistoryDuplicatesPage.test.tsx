import { render, screen, fireEvent, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HistoryDuplicateEntry, HistoryDuplicateGroup } from "@trakt-dashboard/types";
import HistoryDuplicatesPage from "../HistoryDuplicatesPage";
import { useHistoryDuplicates, useRemoveHistoryDuplicates } from "../../hooks";
import { useToast } from "../../lib/toast";

vi.mock("../../hooks", () => ({
    useHistoryDuplicates: vi.fn(),
    useRemoveHistoryDuplicates: vi.fn(),
}));

vi.mock("../../lib/toast", () => ({
    useToast: vi.fn(),
}));

const mockUseHistoryDuplicates = vi.mocked(useHistoryDuplicates);
const mockUseRemoveHistoryDuplicates = vi.mocked(useRemoveHistoryDuplicates);
const mockUseToast = vi.mocked(useToast);

function makeEntry(overrides: Partial<HistoryDuplicateEntry> = {}): HistoryDuplicateEntry {
    return {
        id: 1,
        watchedAt: "2026-01-01T00:00:00.000Z",
        gapFromPreviousHours: null,
        suggested: false,
        ...overrides,
    };
}

function makeEpisodeGroup(overrides: Partial<HistoryDuplicateGroup> = {}): HistoryDuplicateGroup {
    return {
        mediaType: "episode",
        showId: 5,
        showTitle: "Test Show",
        showTranslatedName: null,
        seasonNumber: 3,
        episodeNumber: 67,
        episodeTitle: "Some Episode",
        episodeTranslatedTitle: null,
        movieId: null,
        movieTitle: null,
        runtime: null,
        entries: [makeEntry()],
        ...overrides,
    };
}

function makeMovieGroup(overrides: Partial<HistoryDuplicateGroup> = {}): HistoryDuplicateGroup {
    return {
        mediaType: "movie",
        showId: null,
        showTitle: null,
        showTranslatedName: null,
        seasonNumber: null,
        episodeNumber: null,
        episodeTitle: null,
        episodeTranslatedTitle: null,
        movieId: 20,
        movieTitle: "Some Movie",
        runtime: null,
        entries: [makeEntry({ id: 200 })],
        ...overrides,
    };
}

function renderPage() {
    return render(
        <MemoryRouter>
            <HistoryDuplicatesPage />
        </MemoryRouter>,
    );
}

function checkboxes(container: HTMLElement) {
    return Array.from(container.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[];
}

describe("HistoryDuplicatesPage", () => {
    const toast = vi.fn();
    const mutateAsync = vi.fn();

    beforeEach(() => {
        vi.clearAllMocks();
        mockUseToast.mockReturnValue({ toast } as never);
        mockUseRemoveHistoryDuplicates.mockReturnValue({
            mutateAsync,
            isPending: false,
        } as never);
    });

    it("shows a loading spinner while the audit is loading", () => {
        mockUseHistoryDuplicates.mockReturnValue({
            data: undefined,
            isLoading: true,
            isError: false,
        } as never);
        const { container } = renderPage();
        expect(container.querySelector(".animate-spin")).not.toBeNull();
    });

    it("shows a failure message on error", () => {
        mockUseHistoryDuplicates.mockReturnValue({
            data: undefined,
            isLoading: false,
            isError: true,
        } as never);
        renderPage();
        expect(screen.getByText("加载失败，请重试。")).toBeInTheDocument();
    });

    it("shows the empty state when there are no duplicate groups", () => {
        mockUseHistoryDuplicates.mockReturnValue({
            data: { groups: [], windowHours: 72 },
            isLoading: false,
            isError: false,
        } as never);
        renderPage();
        expect(screen.getByText("未发现待核候选")).toBeInTheDocument();
        expect(
            screen.getByText("当前时间窗内没有找到需要核对的观看记录候选。"),
        ).toBeInTheDocument();
    });

    it("renders an episode group's label with season/episode and title", () => {
        mockUseHistoryDuplicates.mockReturnValue({
            data: { groups: [makeEpisodeGroup()], windowHours: 72 },
            isLoading: false,
            isError: false,
        } as never);
        renderPage();
        expect(screen.getByText("Test Show S03E67 · Some Episode")).toBeInTheDocument();
        // No translation on this group — no secondary "original title" line to show.
        expect(screen.queryByText("Test Show · Some Episode")).toBeNull();
    });

    it("shows the translated name/title as primary and the original as a secondary line when they differ", () => {
        mockUseHistoryDuplicates.mockReturnValue({
            data: {
                groups: [
                    makeEpisodeGroup({
                        showTranslatedName: "测试剧集",
                        episodeTranslatedTitle: "某一集",
                    }),
                ],
                windowHours: 72,
            },
            isLoading: false,
            isError: false,
        } as never);
        renderPage();
        expect(screen.getByText("测试剧集 S03E67 · 某一集")).toBeInTheDocument();
        expect(screen.getByText("Test Show · Some Episode")).toBeInTheDocument();
    });

    it("omits the title separator when the episode has no title", () => {
        mockUseHistoryDuplicates.mockReturnValue({
            data: {
                groups: [makeEpisodeGroup({ episodeTitle: null })],
                windowHours: 72,
            },
            isLoading: false,
            isError: false,
        } as never);
        renderPage();
        expect(screen.getByText("Test Show S03E67")).toBeInTheDocument();
    });

    it("renders a movie group's label as the movie title", () => {
        mockUseHistoryDuplicates.mockReturnValue({
            data: { groups: [makeMovieGroup()], windowHours: 72 },
            isLoading: false,
            isError: false,
        } as never);
        renderPage();
        expect(screen.getByText("Some Movie")).toBeInTheDocument();
    });

    it("shows summary stats including the short-interval burst count only when present", () => {
        const groupWithShortGap = makeEpisodeGroup({
            entries: [
                makeEntry({ id: 1, watchedAt: "2026-01-01T00:00:00.000Z" }),
                makeEntry({
                    id: 2,
                    watchedAt: "2026-01-01T00:22:00.000Z",
                    gapFromPreviousHours: 22 / 60,
                    suggested: true,
                }),
            ],
        });
        mockUseHistoryDuplicates.mockReturnValue({
            data: { groups: [groupWithShortGap], windowHours: 72 },
            isLoading: false,
            isError: false,
        } as never);
        renderPage();
        expect(screen.getByText("共 1 组待核候选")).toBeInTheDocument();
        expect(screen.getByText("待核候选 1 条")).toBeInTheDocument();
        expect(screen.queryByText(/建议删除|确定重复/)).toBeNull();
        expect(screen.getByText("1 组间隔小于 6 小时")).toBeInTheDocument();
    });

    it("omits the short-interval stat when no group has a short gap", () => {
        const group = makeEpisodeGroup({
            entries: [
                makeEntry({ id: 1, watchedAt: "2026-01-01T00:00:00.000Z" }),
                makeEntry({
                    id: 2,
                    watchedAt: "2026-01-04T00:00:00.000Z",
                    gapFromPreviousHours: 72,
                    suggested: true,
                }),
            ],
        });
        mockUseHistoryDuplicates.mockReturnValue({
            data: { groups: [group], windowHours: 72 },
            isLoading: false,
            isError: false,
        } as never);
        renderPage();
        expect(screen.queryByText(/组间隔小于/)).toBeNull();
    });

    it("formats a sub-24h gap in hours and a 24h+ gap in days", () => {
        const group = makeEpisodeGroup({
            entries: [
                makeEntry({ id: 1, watchedAt: "2026-01-01T00:00:00.000Z" }),
                makeEntry({
                    id: 2,
                    watchedAt: "2026-01-01T05:00:00.000Z",
                    gapFromPreviousHours: 5,
                    suggested: true,
                }),
                makeEntry({
                    id: 3,
                    watchedAt: "2026-01-04T05:00:00.000Z",
                    gapFromPreviousHours: 72,
                    suggested: false,
                }),
            ],
        });
        mockUseHistoryDuplicates.mockReturnValue({
            data: { groups: [group], windowHours: 72 },
            isLoading: false,
            isError: false,
        } as never);
        renderPage();
        expect(screen.getByText("距上一条 5 小时")).toBeInTheDocument();
        expect(screen.getByText("距上一条 3 天")).toBeInTheDocument();
    });

    it("shows only the watchedAt event timestamp, never a runtime-derived watch interval", () => {
        const watchedAt = "2026-01-01T00:00:00.000Z";
        const group = makeEpisodeGroup({
            runtime: 24,
            entries: [makeEntry({ id: 1, watchedAt })],
        });
        mockUseHistoryDuplicates.mockReturnValue({
            data: { groups: [group], windowHours: 72 },
            isLoading: false,
            isError: false,
        } as never);
        const { container } = renderPage();
        const eventTime = container.querySelector(".tabular-nums");
        expect(eventTime?.textContent).toBe(new Date(watchedAt).toLocaleString());
        expect(screen.queryByText("→", { exact: false })).toBeNull();
    });

    it("shows no end time when the group's runtime is unknown", () => {
        const group = makeEpisodeGroup({ runtime: null });
        mockUseHistoryDuplicates.mockReturnValue({
            data: { groups: [group], windowHours: 72 },
            isLoading: false,
            isError: false,
        } as never);
        renderPage();
        expect(screen.queryByText("→", { exact: false })).toBeNull();
    });

    it("labels a gap shorter than nominal runtime only as an estimate requiring review", () => {
        const group = makeEpisodeGroup({
            runtime: 24,
            entries: [
                makeEntry({ id: 1, watchedAt: "2026-01-01T00:00:00.000Z" }),
                makeEntry({
                    id: 2,
                    watchedAt: "2026-01-01T00:20:00.000Z",
                    gapFromPreviousHours: 20 / 60,
                    suggested: true,
                }),
            ],
        });
        mockUseHistoryDuplicates.mockReturnValue({
            data: { groups: [group], windowHours: 72 },
            isLoading: false,
            isError: false,
        } as never);
        renderPage();
        expect(screen.getByText("间隔短于名义时长（估算，需核对）")).toBeInTheDocument();
        expect(screen.queryByText("与前一次观看重叠")).toBeNull();
    });

    it.each([24, 30])(
        "does not show a shorter-than-runtime estimate for a %i-minute gap with a 24-minute runtime",
        (gapMinutes) => {
            const group = makeEpisodeGroup({
                runtime: 24,
                entries: [
                    makeEntry({ id: 1, watchedAt: "2026-01-01T00:00:00.000Z" }),
                    makeEntry({
                        id: 2,
                        watchedAt: new Date(
                            Date.parse("2026-01-01T00:00:00.000Z") + gapMinutes * 60000,
                        ).toISOString(),
                        gapFromPreviousHours: gapMinutes / 60,
                        suggested: true,
                    }),
                ],
            });
            mockUseHistoryDuplicates.mockReturnValue({
                data: { groups: [group], windowHours: 72 },
                isLoading: false,
                isError: false,
            } as never);
            renderPage();
            expect(screen.queryByText("间隔短于名义时长（估算，需核对）")).toBeNull();
            expect(screen.queryByText("与前一次观看重叠")).toBeNull();
        },
    );

    it.each([null, 0, -24, NaN, Infinity])(
        "does not estimate from an unknown or invalid runtime (%s)",
        (runtime) => {
            mockUseHistoryDuplicates.mockReturnValue({
                data: {
                    groups: [
                        makeEpisodeGroup({
                            runtime,
                            entries: [
                                makeEntry({ id: 1 }),
                                makeEntry({
                                    id: 2,
                                    watchedAt: "2026-01-01T00:20:00.000Z",
                                    gapFromPreviousHours: 20 / 60,
                                }),
                            ],
                        }),
                    ],
                    windowHours: 72,
                },
                isLoading: false,
                isError: false,
            } as never);
            renderPage();
            expect(screen.queryByText("间隔短于名义时长（估算，需核对）")).toBeNull();
            expect(screen.queryByText("与前一次观看重叠")).toBeNull();
            expect(screen.queryByText("→", { exact: false })).toBeNull();
            expect(screen.queryByText(/Invalid Date/)).toBeNull();
        },
    );

    it.each([-1 / 60, NaN, Infinity])(
        "does not display an estimate, gap, or short-burst count for an invalid gap (%s)",
        (gapFromPreviousHours) => {
            mockUseHistoryDuplicates.mockReturnValue({
                data: {
                    groups: [
                        makeEpisodeGroup({
                            runtime: 24,
                            entries: [
                                makeEntry({ id: 1 }),
                                makeEntry({
                                    id: 2,
                                    watchedAt: "2026-01-01T00:20:00.000Z",
                                    gapFromPreviousHours,
                                }),
                            ],
                        }),
                    ],
                    windowHours: 72,
                },
                isLoading: false,
                isError: false,
            } as never);
            renderPage();
            expect(screen.queryByText("间隔短于名义时长（估算，需核对）")).toBeNull();
            expect(screen.queryByText("与前一次观看重叠")).toBeNull();
            expect(screen.queryByText(/^距上一条/)).toBeNull();
            expect(screen.queryByText(/组间隔小于/)).toBeNull();
        },
    );

    it.each([
        ["2026-01-01T00:00:00.000Z", "invalid"],
        ["invalid", "2026-01-01T00:20:00.000Z"],
        ["2026-01-01T00:00:00.000Z", ""],
        ["2026-01-01T00:20:00.000Z", "2026-01-01T00:00:00.000Z"],
    ])(
        "does not estimate from invalid or reversed event timestamps (%s, %s)",
        (previousTime, currentTime) => {
            mockUseHistoryDuplicates.mockReturnValue({
                data: {
                    groups: [
                        makeEpisodeGroup({
                            runtime: 24,
                            entries: [
                                makeEntry({ id: 1, watchedAt: previousTime }),
                                makeEntry({
                                    id: 2,
                                    watchedAt: currentTime,
                                    gapFromPreviousHours: 20 / 60,
                                }),
                            ],
                        }),
                    ],
                    windowHours: 72,
                },
                isLoading: false,
                isError: false,
            } as never);
            renderPage();
            expect(screen.queryByText("间隔短于名义时长（估算，需核对）")).toBeNull();
            expect(screen.queryByText("与前一次观看重叠")).toBeNull();
            expect(screen.queryByText(/Invalid Date/)).toBeNull();
        },
    );

    it("explains that clustering and nominal runtime cannot establish duplicates or merge different playIds", () => {
        mockUseHistoryDuplicates.mockReturnValue({
            data: { groups: [makeEpisodeGroup()], windowHours: 72 },
            isLoading: false,
            isError: false,
        } as never);
        renderPage();
        expect(screen.getByRole("heading", { name: "观看记录待核候选" })).toBeInTheDocument();
        expect(screen.getByText(/时间窗只用于聚类，不是删除依据/)).toBeInTheDocument();
        expect(screen.getByText(/名义时长估算不能证明记录重复/)).toBeInTheDocument();
        expect(screen.getByText(/合法重看、多端播放、暂停或拖动/)).toBeInTheDocument();
        expect(screen.getByText(/不同 playId 不能自动合并/)).toBeInTheDocument();
    });

    it("starts with zero selection even when entries are suggested by the audit", () => {
        const group = makeEpisodeGroup({
            entries: [
                makeEntry({ id: 1, suggested: false }),
                makeEntry({ id: 2, suggested: true }),
                makeEntry({ id: 3, suggested: true }),
            ],
        });
        mockUseHistoryDuplicates.mockReturnValue({
            data: { groups: [group], windowHours: 72 },
            isLoading: false,
            isError: false,
        } as never);
        const { container } = renderPage();
        const boxes = checkboxes(container);
        expect(boxes.map((b) => b.checked)).toEqual([false, false, false]);
        expect(screen.queryByRole("button", { name: /删除已选中的/ })).toBeNull();
    });

    it("keeps all entries unchecked when the initial asynchronous data arrives", () => {
        mockUseHistoryDuplicates.mockReturnValue({
            data: undefined,
            isLoading: true,
            isError: false,
        } as never);
        const { container, rerender } = renderPage();
        mockUseHistoryDuplicates.mockReturnValue({
            data: {
                groups: [makeEpisodeGroup({ entries: [makeEntry({ id: 1, suggested: true })] })],
                windowHours: 72,
            },
            isLoading: false,
            isError: false,
        } as never);
        rerender(
            <MemoryRouter>
                <HistoryDuplicatesPage />
            </MemoryRouter>,
        );
        expect(checkboxes(container).map((box) => box.checked)).toEqual([false]);
        expect(screen.queryByRole("button", { name: /删除已选中的/ })).toBeNull();
    });

    it("clears explicit selection and closes confirmation when fresh same-window data arrives", async () => {
        mockUseHistoryDuplicates.mockReturnValue({
            data: {
                groups: [makeEpisodeGroup({ entries: [makeEntry({ id: 1 })] })],
                windowHours: 72,
            },
            isLoading: false,
            isError: false,
        } as never);
        const { container, rerender } = renderPage();
        fireEvent.click(checkboxes(container)[0]);
        fireEvent.click(screen.getByRole("button", { name: "删除已选中的 1 条" }));
        expect(screen.getByText("从 Trakt.tv 永久删除这些记录？")).toBeInTheDocument();

        // 返回新对象，即使保留同一 ID，也必须重新由用户核对并勾选。
        mockUseHistoryDuplicates.mockReturnValue({
            data: {
                groups: [
                    makeEpisodeGroup({
                        entries: [
                            makeEntry({ id: 1, suggested: true }),
                            makeEntry({ id: 2, suggested: true }),
                        ],
                    }),
                ],
                windowHours: 72,
            },
            isLoading: false,
            isError: false,
        } as never);
        rerender(
            <MemoryRouter>
                <HistoryDuplicatesPage />
            </MemoryRouter>,
        );

        expect(checkboxes(container).map((box) => box.checked)).toEqual([false, false]);
        expect(screen.queryByRole("button", { name: /删除已选中的/ })).toBeNull();
        expect(mutateAsync).not.toHaveBeenCalled();
        // 退场动画可短暂保留旧按钮，但旧确认回调必须已失效。
        const exitingDialog = screen
            .queryByText("从 Trakt.tv 永久删除这些记录？")
            ?.closest(".hud-panel-strong") as HTMLElement | null;
        if (exitingDialog) {
            fireEvent.click(within(exitingDialog).getByRole("button", { name: "确认" }));
        }
        expect(mutateAsync).not.toHaveBeenCalled();
        await vi.waitFor(() =>
            expect(screen.queryByText("从 Trakt.tv 永久删除这些记录？")).toBeNull(),
        );
        expect(mutateAsync).not.toHaveBeenCalled();
    });

    it("immediately clears selection and confirmation on a window change even while data stays identical", async () => {
        const data = {
            groups: [makeEpisodeGroup({ entries: [makeEntry({ id: 1 })] })],
            windowHours: 72,
        };
        mockUseHistoryDuplicates.mockReturnValue({
            data,
            isLoading: false,
            isError: false,
        } as never);
        const { container } = renderPage();
        fireEvent.click(checkboxes(container)[0]);
        fireEvent.click(screen.getByRole("button", { name: "删除已选中的 1 条" }));
        expect(screen.getByText("从 Trakt.tv 永久删除这些记录？")).toBeInTheDocument();

        // 保留旧响应，模拟新窗口请求尚未返回；不能继续提交旧选择。
        fireEvent.change(screen.getByDisplayValue("72"), { target: { value: "24" } });
        expect(mockUseHistoryDuplicates).toHaveBeenLastCalledWith(24);
        expect(checkboxes(container).map((box) => box.checked)).toEqual([false]);
        expect(screen.queryByRole("button", { name: /删除已选中的/ })).toBeNull();
        expect(mutateAsync).not.toHaveBeenCalled();
        const exitingDialog = screen
            .queryByText("从 Trakt.tv 永久删除这些记录？")
            ?.closest(".hud-panel-strong") as HTMLElement | null;
        if (exitingDialog) {
            fireEvent.click(within(exitingDialog).getByRole("button", { name: "确认" }));
        }
        expect(mutateAsync).not.toHaveBeenCalled();
        await vi.waitFor(() =>
            expect(screen.queryByText("从 Trakt.tv 永久删除这些记录？")).toBeNull(),
        );
        expect(mutateAsync).not.toHaveBeenCalled();

        fireEvent.change(screen.getByDisplayValue("24"), { target: { value: "72" } });
        expect(checkboxes(container).map((box) => box.checked)).toEqual([false]);
    });

    it("submits only newly selected current IDs after an audit refetch removes the previous IDs", async () => {
        mutateAsync.mockResolvedValue({ ok: true, deleted: 1, notFound: 0 });
        mockUseHistoryDuplicates.mockReturnValue({
            data: {
                groups: [makeEpisodeGroup({ entries: [makeEntry({ id: 1 })] })],
                windowHours: 72,
            },
            isLoading: false,
            isError: false,
        } as never);
        const { container, rerender } = renderPage();
        fireEvent.click(checkboxes(container)[0]);
        expect(checkboxes(container)[0].checked).toBe(true);

        mockUseHistoryDuplicates.mockReturnValue({
            data: {
                groups: [makeEpisodeGroup({ entries: [makeEntry({ id: 200, suggested: true })] })],
                windowHours: 72,
            },
            isLoading: false,
            isError: false,
        } as never);
        rerender(
            <MemoryRouter>
                <HistoryDuplicatesPage />
            </MemoryRouter>,
        );
        expect(checkboxes(container)[0].checked).toBe(false);
        expect(mutateAsync).not.toHaveBeenCalled();
        fireEvent.click(checkboxes(container)[0]);
        fireEvent.click(screen.getByRole("button", { name: "删除已选中的 1 条" }));
        const dialog = screen
            .getByText("从 Trakt.tv 永久删除这些记录？")
            .closest(".hud-panel-strong") as HTMLElement;
        fireEvent.click(within(dialog).getByRole("button", { name: "确认" }));
        expect(mutateAsync).toHaveBeenCalledWith([200]);
        await vi.waitFor(() => expect(toast).toHaveBeenCalledWith("已删除 1 条记录", "success"));
    });

    it("toggles an individual checkbox on click", () => {
        mockUseHistoryDuplicates.mockReturnValue({
            data: {
                groups: [makeEpisodeGroup({ entries: [makeEntry({ id: 1 })] })],
                windowHours: 72,
            },
            isLoading: false,
            isError: false,
        } as never);
        const { container } = renderPage();
        const [box] = checkboxes(container);
        expect(box.checked).toBe(false);
        fireEvent.click(box);
        expect(box.checked).toBe(true);
        fireEvent.click(box);
        expect(box.checked).toBe(false);
    });

    it("keeps an explicit selection on a normal rerender with the same window and data", () => {
        const data = {
            groups: [makeEpisodeGroup({ entries: [makeEntry({ id: 1 })] })],
            windowHours: 72,
        };
        mockUseHistoryDuplicates.mockReturnValue({
            data,
            isLoading: false,
            isError: false,
        } as never);
        const { container, rerender } = renderPage();
        fireEvent.click(checkboxes(container)[0]);
        rerender(
            <MemoryRouter>
                <HistoryDuplicatesPage />
            </MemoryRouter>,
        );
        expect(checkboxes(container)[0].checked).toBe(true);
    });

    it("select-all and deselect-all toggle every checkbox", () => {
        const group = makeEpisodeGroup({
            entries: [makeEntry({ id: 1 }), makeEntry({ id: 2 })],
        });
        mockUseHistoryDuplicates.mockReturnValue({
            data: { groups: [group], windowHours: 72 },
            isLoading: false,
            isError: false,
        } as never);
        const { container } = renderPage();

        fireEvent.click(screen.getByText("全选"));
        expect(checkboxes(container).every((b) => b.checked)).toBe(true);

        fireEvent.click(screen.getByText("全不选"));
        expect(checkboxes(container).every((b) => !b.checked)).toBe(true);
    });

    it("hides the floating delete bar when nothing is selected", () => {
        mockUseHistoryDuplicates.mockReturnValue({
            data: {
                groups: [makeEpisodeGroup({ entries: [makeEntry({ id: 1, suggested: false })] })],
                windowHours: 72,
            },
            isLoading: false,
            isError: false,
        } as never);
        renderPage();
        expect(screen.queryByText(/删除已选中的/)).toBeNull();
    });

    it("changes the requested window on input and re-queries", () => {
        mockUseHistoryDuplicates.mockReturnValue({
            data: { groups: [], windowHours: 72 },
            isLoading: false,
            isError: false,
        } as never);
        renderPage();
        expect(mockUseHistoryDuplicates).toHaveBeenLastCalledWith(72);

        fireEvent.change(screen.getByDisplayValue("72"), { target: { value: "24" } });
        expect(mockUseHistoryDuplicates).toHaveBeenLastCalledWith(24);
    });

    it("clamps a cleared/non-numeric window input to the minimum", () => {
        // jsdom's <input type="number"> coerces an invalid typed value (e.g. "abc")
        // down to an empty string at the DOM level before onChange ever fires, and
        // Number("") is 0 — finite, so it reaches the clamp rather than being
        // dropped, landing on MIN_WINDOW_HOURS.
        mockUseHistoryDuplicates.mockReturnValue({
            data: { groups: [], windowHours: 72 },
            isLoading: false,
            isError: false,
        } as never);
        renderPage();
        fireEvent.change(screen.getByDisplayValue("72"), { target: { value: "abc" } });
        expect(mockUseHistoryDuplicates).toHaveBeenLastCalledWith(1);
    });

    describe("delete flow", () => {
        function renderWithOneSelected() {
            mockUseHistoryDuplicates.mockReturnValue({
                data: {
                    groups: [
                        makeEpisodeGroup({ entries: [makeEntry({ id: 1, suggested: true })] }),
                    ],
                    windowHours: 72,
                },
                isLoading: false,
                isError: false,
            } as never);
            const result = renderPage();
            const [box] = checkboxes(result.container);
            expect(box.checked).toBe(false);
            fireEvent.click(box);
            expect(mutateAsync).not.toHaveBeenCalled();
            return result;
        }

        it("opens a confirm dialog naming the selected count and deletes on confirm", async () => {
            mutateAsync.mockResolvedValue({ ok: true, deleted: 1, notFound: 0 });
            renderWithOneSelected();

            fireEvent.click(screen.getByText("删除已选中的 1 条"));
            expect(screen.getByText("从 Trakt.tv 永久删除这些记录？")).toBeInTheDocument();
            const dialog = screen
                .getByText("从 Trakt.tv 永久删除这些记录？")
                .closest(".hud-panel-strong") as HTMLElement;
            expect(within(dialog).getByText(/将删除 1 条记录/)).toBeInTheDocument();

            fireEvent.click(within(dialog).getByRole("button", { name: "确认" }));

            expect(mutateAsync).toHaveBeenCalledWith([1]);
            await vi.waitFor(() =>
                expect(toast).toHaveBeenCalledWith("已删除 1 条记录", "success"),
            );
        });

        it("cancels without deleting", () => {
            renderWithOneSelected();
            fireEvent.click(screen.getByText("删除已选中的 1 条"));
            const dialog = screen
                .getByText("从 Trakt.tv 永久删除这些记录？")
                .closest(".hud-panel-strong") as HTMLElement;
            fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
            expect(mutateAsync).not.toHaveBeenCalled();
        });

        it("shows the thrown error message when the removal fails", async () => {
            mutateAsync.mockRejectedValue(new Error("network down"));
            renderWithOneSelected();
            fireEvent.click(screen.getByText("删除已选中的 1 条"));
            const dialog = screen
                .getByText("从 Trakt.tv 永久删除这些记录？")
                .closest(".hud-panel-strong") as HTMLElement;
            fireEvent.click(within(dialog).getByRole("button", { name: "确认" }));

            await vi.waitFor(() => expect(toast).toHaveBeenCalledWith("network down", "error"));
        });

        it("falls back to the generic failure message when the rejection has no message", async () => {
            mutateAsync.mockRejectedValue({});
            renderWithOneSelected();
            fireEvent.click(screen.getByText("删除已选中的 1 条"));
            const dialog = screen
                .getByText("从 Trakt.tv 永久删除这些记录？")
                .closest(".hud-panel-strong") as HTMLElement;
            fireEvent.click(within(dialog).getByRole("button", { name: "确认" }));

            await vi.waitFor(() =>
                expect(toast).toHaveBeenCalledWith("删除失败，请重试。", "error"),
            );
        });
    });
});
