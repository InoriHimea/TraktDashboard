import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import MoviesPage from "../MoviesPage";

const mocks = vi.hoisted(() => ({ useMoviesProgress: vi.fn() }));

vi.mock("../../hooks", () => ({ useMoviesProgress: mocks.useMoviesProgress }));

vi.mock("../../components/MovieCard", () => ({
    MovieCard: ({ movie }: { movie: { movie: { id: number; title: string } } }) => (
        <div>{movie.movie.title}</div>
    ),
}));

beforeEach(() => {
    vi.clearAllMocks();
    mocks.useMoviesProgress.mockReturnValue({
        data: {
            pages: [
                { data: [{ movie: { id: 1, title: "Arrival" } }], total: 1, limit: 50, offset: 0 },
            ],
            pageParams: [0],
        },
        isLoading: false,
        error: null,
        isFetching: false,
        refetch: vi.fn(),
        fetchNextPage: vi.fn(),
        hasNextPage: false,
        isFetchingNextPage: false,
    });
});

describe("MoviesPage", () => {
    it("renders movies from useMoviesProgress via MovieCard", () => {
        render(<MoviesPage />);
        expect(screen.getByText("Arrival")).toBeInTheDocument();
    });

    it("hides the filter row (hideFilters is passed through)", () => {
        render(<MoviesPage />);
        // "已观看" = "watched" (zh-CN); MediaListPage renders filter labels via t(),
        // so its absence confirms hideFilters suppressed the filter row entirely.
        expect(screen.queryByText("已观看")).not.toBeInTheDocument();
    });

    it("shows the loading label while fetching", () => {
        mocks.useMoviesProgress.mockReturnValue({
            data: undefined,
            isLoading: true,
            error: null,
            isFetching: true,
            refetch: vi.fn(),
            fetchNextPage: vi.fn(),
            hasNextPage: false,
            isFetchingNextPage: false,
        });
        render(<MoviesPage />);
        // "正在加载电影…" = "loading movies…" (zh-CN default locale).
        expect(screen.getByText("正在加载电影…")).toBeInTheDocument();
    });

    it("shows the real total from the API, not the fetched page size", () => {
        mocks.useMoviesProgress.mockReturnValue({
            data: {
                pages: [
                    {
                        data: [{ movie: { id: 1, title: "Arrival" } }],
                        total: 83,
                        limit: 50,
                        offset: 0,
                    },
                ],
                pageParams: [0],
            },
            isLoading: false,
            error: null,
            isFetching: false,
            refetch: vi.fn(),
            fetchNextPage: vi.fn(),
            hasNextPage: true,
            isFetchingNextPage: false,
        });
        render(<MoviesPage />);
        expect(screen.getByText(/83/)).toBeInTheDocument();
        expect(screen.getByText("加载更多")).toBeInTheDocument();
    });

    // 本次 followup 新增：实际 DOM 多页展平和真实按钮事件，不只检查 mock 字段。
    it("followup 多页按顺序展平且点击按钮调用 fetchNextPage", () => {
        const fetchNextPage = vi.fn();
        mocks.useMoviesProgress.mockReturnValue({
            data: {
                pages: [
                    {
                        data: [{ movie: { id: 1, title: "Arrival" } }],
                        total: 3,
                        limit: 1,
                        offset: 0,
                    },
                    {
                        data: [{ movie: { id: 2, title: "Blade Runner" } }],
                        total: 3,
                        limit: 1,
                        offset: 1,
                    },
                ],
                pageParams: [0, 1],
            },
            isLoading: false,
            error: null,
            isFetching: false,
            refetch: vi.fn(),
            fetchNextPage,
            hasNextPage: true,
            isFetchingNextPage: false,
        });
        render(<MoviesPage />);
        const first = screen.getByText("Arrival"),
            second = screen.getByText("Blade Runner");
        expect(
            first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
        expect(fetchNextPage).toHaveBeenCalledTimes(1);
    });
});
