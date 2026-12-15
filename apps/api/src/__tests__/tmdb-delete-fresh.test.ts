import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userSettings } from "@trakt-dashboard/db";

const state = vi.hoisted(() => ({
    fetch: vi.fn(),
    insert: vi.fn(),
    selectedTables: [] as unknown[],
}));
vi.mock("@trakt-dashboard/db", async () => ({
    ...(await vi.importActual("@trakt-dashboard/db")),
    getDb: () => ({
        select: () => ({
            from: (table: unknown) => {
                state.selectedTables.push(table);
                if (table !== userSettings) throw new Error("metadata cache read forbidden");
                return { where: async () => [{ httpProxy: null }] };
            },
        }),
        insert: state.insert,
    }),
}));
vi.mock("../lib/http.js", () => ({ providerFetch: state.fetch }));
vi.mock("../lib/rate-limit.js", () => ({ getProviderRateLimiter: () => undefined }));

import {
    getTmdbMovieForDeletion,
    getTmdbSeasonForDeletion,
    getTmdbShowForDeletion,
} from "../services/tmdb.js";

beforeEach(() => {
    vi.resetAllMocks();
    state.selectedTables = [];
    state.insert.mockImplementation(() => {
        throw new Error("cache write forbidden");
    });
    vi.stubEnv("TMDB_API_KEY", "synthetic-key");
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"])
        vi.stubEnv(key, "");
    vi.stubGlobal(
        "fetch",
        vi.fn(() => {
            throw new Error("unmocked transport forbidden");
        }),
    );
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

const cases = [
    { label: "show", request: () => getTmdbShowForDeletion(100, 1), path: "/tv/100" },
    {
        label: "season",
        request: () => getTmdbSeasonForDeletion(100, 1, 1),
        path: "/tv/100/season/1",
    },
    { label: "movie", request: () => getTmdbMovieForDeletion(900, 1), path: "/movie/900" },
];

describe("fresh metadata for destructive-action preflight", () => {
    it.each(cases)(
        "$label always fetches rather than using or writing the display cache",
        async ({ request, path }) => {
            state.fetch.mockImplementation(async () => new Response(JSON.stringify({ id: 100 })));
            await expect(request()).resolves.toEqual({ id: 100 });
            await expect(request()).resolves.toEqual({ id: 100 });
            expect(state.fetch).toHaveBeenCalledTimes(2);
            const call = state.fetch.mock.calls[0]![0];
            expect(new URL(call.url).pathname).toBe("/3" + path);
            expect(call.timeoutMs).toBe(12000);
            expect(state.selectedTables).toEqual([userSettings, userSettings]);
            expect(state.insert).not.toHaveBeenCalled();
        },
    );

    it.each(cases)(
        "$label propagates provider failure without stale fallback",
        async ({ request }) => {
            state.fetch.mockResolvedValue(new Response("{}", { status: 503 }));
            await expect(request()).rejects.toThrow("TMDB 503");
            expect(state.selectedTables).toEqual([userSettings]);
            expect(state.insert).not.toHaveBeenCalled();
        },
    );

    it.each(cases)("$label rejects malformed provider JSON", async ({ request }) => {
        state.fetch.mockResolvedValue(new Response("not-json"));
        await expect(request()).rejects.toThrow();
        expect(state.selectedTables).toEqual([userSettings]);
        expect(state.insert).not.toHaveBeenCalled();
    });

    it("rejects invalid target identifiers before configuration or transport access", async () => {
        await expect(getTmdbShowForDeletion(Number.NaN, 1)).rejects.toThrow(
            "Invalid deletion metadata request",
        );
        await expect(getTmdbMovieForDeletion(1, 0)).rejects.toThrow(
            "Invalid deletion metadata request",
        );
        await expect(getTmdbSeasonForDeletion(1, -1, 1)).rejects.toThrow(
            "Invalid deletion metadata request",
        );
        expect(state.fetch).not.toHaveBeenCalled();
        expect(state.selectedTables).toEqual([]);
    });
});
