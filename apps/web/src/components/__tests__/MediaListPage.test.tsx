import { render, screen, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Tv2, Film } from "lucide-react";
import { MediaListPage, type MediaFilterOption } from "../MediaListPage";

// Deliberately fake, nonexistent translation keys: `t()` falls back to
// returning the key verbatim when no translation entry exists, so these
// render literally instead of resolving to real (Chinese) UI strings.
const FILTERS: MediaFilterOption[] = [
    { key: "shows", labelKey: "test.fakeShowsFilter", icon: Tv2, color: "#111" },
    { key: "movies", labelKey: "test.fakeMoviesFilter", icon: Film, color: "#222" },
];

function baseProps(overrides: Record<string, unknown> = {}) {
    return {
        filters: FILTERS,
        filter: "shows",
        onFilterChange: vi.fn(),
        search: "",
        onSearchChange: vi.fn(),
        searchPlaceholder: "search…",
        items: [] as unknown[],
        isLoading: false,
        error: null,
        isFetching: false,
        onRetry: vi.fn(),
        countLabel: "2 items",
        loadingLabel: "Loading…",
        errorLabel: "Failed to load",
        emptyLabel: "Nothing here",
        searchEmptyLabel: "No results",
        importHint: "Import hint",
        renderItem: (item: unknown, i: number) => <div key={i}>{String(item)}</div>,
        ...overrides,
    };
}

describe("MediaListPage", () => {
    it("renders filter buttons and calls onFilterChange when clicked", () => {
        const onFilterChange = vi.fn();
        render(<MediaListPage {...baseProps({ onFilterChange })} />);
        fireEvent.click(screen.getByText("test.fakeMoviesFilter"));
        expect(onFilterChange).toHaveBeenCalledWith("movies");
    });

    it("hides filter buttons when hideFilters is set", () => {
        render(<MediaListPage {...baseProps({ hideFilters: true })} />);
        expect(screen.queryByText("test.fakeMoviesFilter")).not.toBeInTheDocument();
    });

    it("calls onSearchChange as the user types", () => {
        const onSearchChange = vi.fn();
        render(<MediaListPage {...baseProps({ onSearchChange })} />);
        fireEvent.change(screen.getByPlaceholderText("search…"), { target: { value: "abc" } });
        expect(onSearchChange).toHaveBeenCalledWith("abc");
    });

    it("shows a clear button when search is non-empty and clears it on click", () => {
        const onSearchChange = vi.fn();
        render(<MediaListPage {...baseProps({ search: "abc", onSearchChange })} />);
        // "清除搜索" = "clear search" (zh-CN default locale).
        fireEvent.click(screen.getByLabelText("清除搜索"));
        expect(onSearchChange).toHaveBeenCalledWith("");
    });

    it("shows the loading state", () => {
        render(<MediaListPage {...baseProps({ isLoading: true })} />);
        expect(screen.getByText("Loading…")).toBeInTheDocument();
    });

    it("shows the error state and calls onRetry", () => {
        const onRetry = vi.fn();
        render(<MediaListPage {...baseProps({ error: new Error("boom"), onRetry })} />);
        expect(screen.getByText("Failed to load")).toBeInTheDocument();
        // "重试" = "retry" (zh-CN default locale).
        fireEvent.click(screen.getByText("重试"));
        expect(onRetry).toHaveBeenCalled();
    });

    it("shows the plain empty state (no search) with the import hint", () => {
        render(<MediaListPage {...baseProps({ items: [] })} />);
        expect(screen.getByText("Nothing here")).toBeInTheDocument();
        expect(screen.getByText("Import hint")).toBeInTheDocument();
    });

    it("shows the search-empty state (no import hint) when searching", () => {
        render(<MediaListPage {...baseProps({ items: [], search: "xyz" })} />);
        expect(screen.getByText("No results")).toBeInTheDocument();
        expect(screen.queryByText("Import hint")).not.toBeInTheDocument();
    });

    it("renders items via renderItem", () => {
        render(<MediaListPage {...baseProps({ items: ["one", "two"] })} />);
        expect(screen.getByText("one")).toBeInTheDocument();
        expect(screen.getByText("two")).toBeInTheDocument();
    });

    it("renders the headerSlot above the content", () => {
        render(<MediaListPage {...baseProps({ headerSlot: <div>banner</div>, items: ["one"] })} />);
        expect(screen.getByText("banner")).toBeInTheDocument();
    });

    it("focuses the search input when '/' is pressed outside of an input", () => {
        render(<MediaListPage {...baseProps()} />);
        const input = screen.getByPlaceholderText("search…");
        fireEvent.keyDown(window, { key: "/" });
        expect(input).toHaveFocus();
    });

    it("clears the search and blurs when Escape is pressed while focused", () => {
        const onSearchChange = vi.fn();
        render(<MediaListPage {...baseProps({ search: "abc", onSearchChange })} />);
        const input = screen.getByPlaceholderText("search…");
        input.focus();
        fireEvent.keyDown(window, { key: "Escape" });
        expect(onSearchChange).toHaveBeenCalledWith("");
    });
});

// 本次 followup 新增：保留真实 effect 回调，以可控 observer 投递相交/已排队通知。
function followupObservers() {
    const instances: Array<{
        fire: (intersecting: boolean) => void;
        disconnect: ReturnType<typeof vi.fn>;
    }> = [];
    class Observer {
        observe = vi.fn();
        disconnect = vi.fn();
        constructor(callback: IntersectionObserverCallback) {
            instances.push({
                fire: (isIntersecting) =>
                    callback(
                        [{ isIntersecting } as IntersectionObserverEntry],
                        this as unknown as IntersectionObserver,
                    ),
                disconnect: this.disconnect,
            });
        }
    }
    vi.stubGlobal("IntersectionObserver", Observer);
    return instances;
}

describe("followup observer", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("hasMore=false 不触发已排队回调且卸载 disconnect", () => {
        const observers = followupObservers(),
            onLoadMore = vi.fn();
        const props = baseProps({ items: ["one"], hasMore: true, onLoadMore });
        const view = render(<MediaListPage {...props} />);
        expect(observers).toHaveLength(1);
        observers[0].fire(false);
        expect(onLoadMore).not.toHaveBeenCalled();
        observers[0].fire(true);
        expect(onLoadMore).toHaveBeenCalledTimes(1);
        view.rerender(<MediaListPage {...props} hasMore={false} />);
        expect(observers[0].disconnect).toHaveBeenCalledTimes(1);
        observers[0].fire(true);
        expect(onLoadMore).toHaveBeenCalledTimes(1);
        expect(observers).toHaveLength(1);
        view.rerender(<MediaListPage {...props} />);
        expect(observers).toHaveLength(2);
        view.unmount();
        expect(observers[1].disconnect).toHaveBeenCalledTimes(1);
    });

    it("加载中不创建新 observer 且不触发已排队回调", () => {
        const observers = followupObservers(),
            onLoadMore = vi.fn();
        const props = baseProps({ items: ["one"], hasMore: true, onLoadMore });
        const view = render(<MediaListPage {...props} />);
        expect(observers).toHaveLength(1);
        view.rerender(<MediaListPage {...props} isLoadingMore />);
        // 实际调用 effect 创建的回调，而不是仅断言 isLoadingMore 这个 mock 字段。
        for (const observer of observers) observer.fire(true);
        expect(onLoadMore).not.toHaveBeenCalled();
        expect(observers).toHaveLength(1);
        expect(observers[0].disconnect).toHaveBeenCalledTimes(1);
        view.unmount();
    });
});
