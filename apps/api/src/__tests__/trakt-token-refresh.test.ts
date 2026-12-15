import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const TEST_USER_ID = 42;

const dbMock = vi.hoisted(() => ({
    db: null as any,
}));

const redisMock = vi.hoisted(() => ({
    redis: null as any,
}));

vi.mock("@trakt-dashboard/db", async () => {
    const actual =
        await vi.importActual<typeof import("@trakt-dashboard/db")>("@trakt-dashboard/db");
    return {
        ...actual,
        getDb: () => dbMock.db,
    };
});

vi.mock("../jobs/scheduler.js", () => ({
    getRedis: () => redisMock.redis,
}));

type UserRow = {
    id: number;
    traktAccessToken: string;
    traktRefreshToken: string;
    tokenExpiresAt: Date;
};

class SelectBuilder implements PromiseLike<unknown[]> {
    constructor(private readonly result: unknown[]) {}

    from() {
        return this;
    }

    where() {
        return this;
    }

    then<TResult1 = unknown[], TResult2 = never>(
        onfulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
        return Promise.resolve(this.result).then(onfulfilled, onrejected);
    }
}

class UpdateBuilder {
    constructor(private readonly result: unknown[]) {}

    set() {
        return this;
    }

    where() {
        return this;
    }

    returning() {
        return Promise.resolve(this.result);
    }
}

function makeDb(selectResults: unknown[][], updateResults: unknown[][] = [[{}]]) {
    const claimed = new Set<string>();
    return {
        select: vi.fn(() => new SelectBuilder(selectResults.shift() ?? [])),
        update: vi.fn(() => new UpdateBuilder(updateResults.shift() ?? [])),
        insert: vi.fn(() => ({
            values: ({ tokenFingerprint }: { tokenFingerprint: string }) => ({
                onConflictDoNothing: () => ({
                    returning: async () => {
                        if (claimed.has(tokenFingerprint)) return [];
                        claimed.add(tokenFingerprint);
                        return [{ attemptedAt: new Date() }];
                    },
                }),
            }),
        })),
    };
}

function makeUser(overrides: Partial<UserRow> = {}): UserRow {
    return {
        id: TEST_USER_ID,
        traktAccessToken: "access-old",
        traktRefreshToken: "refresh-old",
        tokenExpiresAt: new Date(Date.now() - 60_000),
        ...overrides,
    };
}

function jsonResponse(status: number, body: unknown, headers?: Record<string, string>) {
    return new Response(JSON.stringify(body), { status, headers });
}

function refreshResponse() {
    return jsonResponse(200, {
        access_token: "access-new",
        refresh_token: "refresh-new",
        token_type: "Bearer",
        created_at: Math.floor(Date.now() / 1000),
        expires_in: 3600,
    });
}

async function loadClient() {
    vi.resetModules();
    const mod = await import("../services/trakt.js");
    return mod.getTraktClient();
}

beforeEach(() => {
    vi.stubEnv("TRAKT_CLIENT_ID", "client-id");
    vi.stubEnv("TRAKT_CLIENT_SECRET", "client-secret");
    vi.stubEnv("TRAKT_REDIRECT_URI", "http://localhost/callback");
    vi.stubEnv("TRAKT_AUTH_MODE", "pkce");
    redisMock.redis = {
        set: vi.fn(),
        eval: vi.fn(),
    };
    vi.restoreAllMocks();
});

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe("Trakt token refresh", () => {
    it("refreshes an expired token once and releases only the owned Redis lock", async () => {
        const future = new Date(Date.now() + 60 * 60 * 1000);
        dbMock.db = makeDb([[makeUser()], [makeUser()]], [[{ traktAccessToken: "access-new" }]]);
        redisMock.redis.set.mockResolvedValue("OK");
        vi.stubGlobal(
            "fetch",
            vi
                .fn()
                .mockResolvedValueOnce(refreshResponse())
                .mockResolvedValueOnce(jsonResponse(200, [])),
        );

        const client = await loadClient();
        await client.getWatchedMovies(TEST_USER_ID);

        expect(redisMock.redis.set).toHaveBeenCalledWith(
            "lock:token-refresh:42",
            expect.any(String),
            "PX",
            45_000,
            "NX",
        );
        expect(redisMock.redis.eval).toHaveBeenCalledWith(
            expect.stringContaining("redis.call('get', KEYS[1])"),
            1,
            "lock:token-refresh:42",
            expect.any(String),
        );
        expect(dbMock.db.update).toHaveBeenCalledTimes(1);
        const [refreshUrl, refreshInit] = vi.mocked(fetch).mock.calls[0];
        expect(refreshUrl).toBe("https://auth.trakt.tv/oauth/token");
        expect(refreshInit).toMatchObject({
            method: "POST",
            redirect: "error",
            headers: { "trakt-api-key": "client-id", "trakt-api-version": "2" },
        });
        expect(JSON.parse(String(refreshInit?.body))).toEqual({
            client_id: "client-id",
            redirect_uri: "http://localhost/callback",
            refresh_token: "refresh-old",
            grant_type: "refresh_token",
        });
        expect(fetch).toHaveBeenLastCalledWith(
            expect.stringContaining("/sync/watched/movies"),
            expect.objectContaining({
                headers: expect.objectContaining({ Authorization: "Bearer access-new" }),
            }),
        );
        expect(future.getTime()).toBeGreaterThan(Date.now());
    });

    it("re-reads the DB while waiting and uses a fresh token without refreshing", async () => {
        vi.useFakeTimers();
        dbMock.db = makeDb([
            [makeUser()],
            [
                makeUser({
                    traktAccessToken: "access-fresh",
                    tokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
                }),
            ],
        ]);
        redisMock.redis.set.mockResolvedValue(null);
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(200, [])));

        const client = await loadClient();
        const promise = client.getWatchedMovies(TEST_USER_ID);
        await vi.advanceTimersByTimeAsync(300);
        await promise;

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch).toHaveBeenCalledWith(
            expect.stringContaining("/sync/watched/movies"),
            expect.objectContaining({
                headers: expect.objectContaining({ Authorization: "Bearer access-fresh" }),
            }),
        );
        vi.useRealTimers();
    });

    it("surfaces refresh status without the remote body", async () => {
        dbMock.db = makeDb([[makeUser()], [makeUser()]]);
        redisMock.redis.set.mockResolvedValue("OK");
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue(new Response("server down", { status: 503 })),
        );

        const client = await loadClient();
        await expect(client.getWatchedMovies(TEST_USER_ID)).rejects.toMatchObject({
            name: "TraktApiError",
            status: 503,
            body: "Trakt refresh rejected",
        });
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("does not dispatch the same refresh token after a lost response, even in a new client", async () => {
        dbMock.db = makeDb([[makeUser()], [makeUser()], [makeUser()], [makeUser()]]);
        redisMock.redis.set.mockResolvedValue("OK");
        const fetchMock = vi.fn().mockRejectedValue(new Error("synthetic response lost"));
        vi.stubGlobal("fetch", fetchMock);

        const first = await loadClient();
        await expect(first.getWatchedMovies(TEST_USER_ID)).rejects.toThrow("result unconfirmed");
        const second = await loadClient();
        await expect(second.getWatchedMovies(TEST_USER_ID)).rejects.toThrow(
            "requires reconciliation",
        );

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledWith(
            "https://auth.trakt.tv/oauth/token",
            expect.objectContaining({ method: "POST" }),
        );
        expect(redisMock.redis.eval).toHaveBeenCalledTimes(2);
        expect(dbMock.db.update).not.toHaveBeenCalled();
    });

    it("does not dispatch when the durable claim cannot be confirmed", async () => {
        dbMock.db = makeDb([[makeUser()], [makeUser()]]);
        dbMock.db.insert.mockImplementationOnce(() => {
            throw new Error("unconfirmed insert");
        });
        redisMock.redis.set.mockResolvedValue("OK");
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);

        const client = await loadClient();
        await expect(client.getWatchedMovies(TEST_USER_ID)).rejects.toThrow(
            "dispatch record unconfirmed",
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("re-reads after a lost DB update race and uses the fresher token", async () => {
        dbMock.db = makeDb(
            [
                [makeUser()],
                [makeUser()],
                [
                    makeUser({
                        traktAccessToken: "access-raced",
                        tokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
                    }),
                ],
                [],
            ],
            [[]],
        );
        redisMock.redis.set.mockResolvedValue("OK");
        vi.stubGlobal(
            "fetch",
            vi
                .fn()
                .mockResolvedValueOnce(refreshResponse())
                .mockResolvedValueOnce(jsonResponse(200, [])),
        );

        const client = await loadClient();
        await client.getWatchedMovies(TEST_USER_ID);

        expect(fetch).toHaveBeenLastCalledWith(
            expect.stringContaining("/sync/watched/movies"),
            expect.objectContaining({
                headers: expect.objectContaining({ Authorization: "Bearer access-raced" }),
            }),
        );
    });
});
