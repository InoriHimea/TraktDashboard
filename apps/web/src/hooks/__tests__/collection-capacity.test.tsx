import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { api } from "../../lib/api";
import { useCollectionCapacity } from "../index";

vi.mock("../../lib/api", () => ({
    api: {
        collection: {
            capacity: vi.fn(),
        },
    },
}));

const clients: QueryClient[] = [];

function makeWrapper() {
    const client = new QueryClient({
        defaultOptions: {
            queries: { retry: false, gcTime: 0 },
        },
    });
    clients.push(client);
    return function Wrapper({ children }: { children: ReactNode }) {
        return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    };
}

beforeEach(() => {
    vi.mocked(api.collection.capacity).mockResolvedValue({
        data: { used: 2, limit: 1000, pct: 0, nearLimit: false },
    });
});

afterEach(() => {
    cleanup();
    for (const client of clients.splice(0)) client.clear();
    vi.clearAllMocks();
});

describe("useCollectionCapacity request gate", () => {
    it("does not request remote capacity when explicitly disabled", async () => {
        const { result } = renderHook(() => useCollectionCapacity(false), {
            wrapper: makeWrapper(),
        });

        await waitFor(() => expect(result.current.fetchStatus).toBe("idle"));
        expect(api.collection.capacity).not.toHaveBeenCalled();
        expect(result.current.data).toBeUndefined();
    });

    it("keeps the default enabled request and response unwrapping", async () => {
        const { result } = renderHook(() => useCollectionCapacity(), {
            wrapper: makeWrapper(),
        });

        await waitFor(() => expect(result.current.isSuccess).toBe(true));
        expect(api.collection.capacity).toHaveBeenCalledTimes(1);
        expect(result.current.data).toEqual({
            used: 2,
            limit: 1000,
            pct: 0,
            nearLimit: false,
        });
    });
});
