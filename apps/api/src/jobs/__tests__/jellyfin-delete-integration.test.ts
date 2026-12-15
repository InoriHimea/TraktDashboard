import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import {
    episodes,
    jellyfinDeleteExclusions,
    jellyfinDeleteHistory,
    jellyfinDeleteQueue,
    movies,
    shows,
    userSettings,
    userShowProgress,
    watchHistory,
} from "@trakt-dashboard/db";

const io = vi.hoisted(() => ({
    getDb: vi.fn(),
    providerFetch: vi.fn(),
    deleteItem: vi.fn<(cfg: { url: string; apiKey: string }, id: string) => Promise<void>>(),
}));
vi.mock("@trakt-dashboard/db", async () => ({
    ...(await vi.importActual("@trakt-dashboard/db")),
    getDb: io.getDb,
}));
vi.mock("../../lib/http.js", () => ({ providerFetch: io.providerFetch }));
vi.mock("../../lib/encrypt.js", () => ({
    decryptToken: (key: string) => (key === "cipher" ? "fixture-key" : key),
}));
vi.mock("../../lib/secret.js", () => ({ resolveApiSecret: () => "synthetic-secret-not-used" }));
vi.mock("../../lib/push.js", () => ({ isPushConfigured: () => false, sendPush: vi.fn() }));
vi.mock("../../services/jellyfin.js", async () => ({
    ...(await vi.importActual("../../services/jellyfin.js")),
    deleteJellyfinItem: io.deleteItem,
}));

import { deleteJellyfinItem, jellyfinFetch } from "../../services/jellyfin.js";
import { getTmdbShowForDeletion } from "../../services/tmdb.js";
import { fetchJellyfinDeletionEpisodes } from "../../services/jellyfin-delete-snapshot.js";
import { DeleteSafetyError, planShowLeafDeletion } from "../jellyfin-delete-evidence.js";
import {
    DELETE_PROOF_MAX_AGE_MS,
    executeDeletionPlan,
    prepareDeletion,
    type DeletionTarget,
} from "../jellyfin-delete-preflight.js";
import { deleteQueueEntryNow, runJellyfinAutoDelete } from "../jellyfin-auto-delete.js";

type Item = Record<string, unknown>;
const NOW = new Date("2026-10-27T12:00:00.000Z");
const cfg = { url: "http://synthetic-jellyfin.invalid", apiKey: "fixture-key" };
const FIELDS = "ProviderIds,ParentId,Path,DateCreated,MediaSources";
let boundaryFailures: string[] = [];

// Only I/O, credential resolution and push are replaced. The planner, metadata
// readers, paging/fingerprinting, preflight, executor and queue entrypoint are real.
function guarded<T>(operation: () => T): T {
    try {
        return operation();
    } catch (error) {
        boundaryFailures.push(String(error));
        throw error;
    }
}

function episode(number: number): Item {
    const path = `/synthetic/show/S01E${String(number).padStart(2, "0")}.mkv`;
    return {
        Id: `episode-${number}`,
        Type: "Episode",
        IsFolder: false,
        ProviderIds: { Tmdb: String(1000 + number) },
        ParentId: "season-1",
        SeriesId: "series-1",
        ParentIndexNumber: 1,
        IndexNumber: number,
        Path: path,
        DateCreated: "2026-10-01T00:00:00.000Z",
        UserData: { Played: true, UserId: "11111111222233334444555555555555" },
        MediaSources: [
            {
                Id: `source-${number}`,
                Path: path,
                Protocol: "File",
                Container: "mkv",
                Size: 123456,
                MediaStreams: [{ Index: 0, Type: "Video", Codec: "h264" }],
            },
        ],
    };
}

function fixture(count = 2, kind: "season" | "show" | "movie" = "season") {
    const target: DeletionTarget =
        kind === "movie"
            ? { showId: null, movieId: 7, tmdbId: 900, seasonNumber: null }
            : { showId: 5, movieId: null, tmdbId: 100, seasonNumber: kind === "show" ? null : 1 };
    const local = Array.from({ length: count }, (_, i) => ({
        tmdbId: 1001 + i,
        seasonNumber: 1,
        episodeNumber: i + 1,
        watched: true,
    }));
    const movie: Item = {
        Id: "movie-1",
        Type: "Movie",
        IsFolder: false,
        ProviderIds: { Tmdb: "900" },
        ParentId: "lib1",
        Path: "/synthetic/movie.mkv",
        DateCreated: "2026-10-01T00:00:00.000Z",
        UserData: { Played: true, UserId: "11111111222233334444555555555555" },
        MediaSources: [
            { Id: "movie-source", Path: "/synthetic/movie.mkv", Protocol: "File", Size: 123456 },
        ],
    };
    const state = {
        scheduled: false,
        admit: false,
        settings: {
            enabled: true,
            url: cfg.url,
            key: "cipher",
            libraries: '["lib1"]',
            boundUserId: "11111111222233334444555555555555" as string | null,
        },
        user: {
            Id: "11111111222233334444555555555555",
            Name: "Synthetic account",
            Policy: { IsDisabled: false },
        } as Item,
        afterPlayedGet: undefined as ((id: string) => void) | undefined,
        userStatus: 200,
        queue: [
            {
                id: 10,
                showId: target.showId,
                movieId: target.movieId,
                seasonNumber: target.seasonNumber,
            },
        ],
        exclusions: [] as Array<{
            seasonNumber: number | null;
            mode: string;
            deferUntil: Date | null;
        }>,
        local,
        items: kind === "movie" ? [movie] : local.map((_, i) => episode(i + 1)),
        show: {
            id: 100,
            status: "Ended",
            number_of_seasons: 1,
            number_of_episodes: count,
            seasons: [{ season_number: 1, episode_count: count }],
        },
        season: {
            id: 10001,
            season_number: 1,
            episodes: local.map((e) => ({
                id: e.tmdbId,
                season_number: 1,
                episode_number: e.episodeNumber,
                air_date: "2026-09-01",
            })),
        },
        latest: new Date("2026-08-01T00:00:00.000Z"),
        localTmdbId: target.tmdbId,
        providerStatus: 200,
        failedLibrary: "",
        corruptLastPage: false,
        failDeleteId: "",
        history: [] as Item[],
        writes: [] as string[],
        getPaths: [] as string[],
        metadataPaths: [] as string[],
        events: [] as string[],
        afterLeafGet: undefined as ((id: string) => void) | undefined,
        leafResponse: undefined as ((item: Item) => Item) | undefined,
        afterDelete: undefined as ((id: string) => void) | undefined,
    };
    const dialect = new PgDialect();
    const query = (predicate: unknown) =>
        dialect.sqlToQuery(predicate as Parameters<PgDialect["sqlToQuery"]>[0]);
    const db = {
        select(selection: Record<string, unknown> = {}) {
            let table: unknown;
            let joined: unknown;
            let predicate: unknown;
            const rows = () =>
                guarded(() => {
                    const compiled = query(predicate);
                    const scheduledUsers =
                        state.scheduled && table === userSettings && "userId" in selection;
                    if (scheduledUsers) {
                        expect(compiled.sql).toContain('"jellyfin_auto_delete_enabled"');
                        expect(compiled.params).toContain(true);
                        for (const column of [
                            "jellyfin_url",
                            "jellyfin_api_key",
                            "jellyfin_auto_delete_library_ids",
                        ])
                            expect(compiled.sql).toContain(`"${column}" is not null`);
                        return state.settings.enabled
                            ? [
                                  {
                                      userId: 1,
                                      jellyfinUrl: state.settings.url,
                                      jellyfinApiKey: state.settings.key,
                                      jellyfinAutoDeleteLibraryIds: state.settings.libraries,
                                      displayLanguage: "zh-CN",
                                  },
                              ]
                            : [];
                    }
                    if (
                        [
                            userSettings,
                            jellyfinDeleteQueue,
                            jellyfinDeleteExclusions,
                            watchHistory,
                            userShowProgress,
                        ].some((value) => value === table)
                    ) {
                        expect(compiled.sql).toContain('"user_id"');
                        expect(compiled.params).toContain(1);
                    }
                    if (table === userSettings) {
                        if ("httpProxy" in selection) return [{ httpProxy: null }];
                        if ("jellyfinUrl" in selection)
                            return [
                                {
                                    jellyfinUrl: state.settings.url,
                                    jellyfinApiKey: state.settings.key,
                                    jellyfinAutoDeleteLibraryIds: state.settings.libraries,
                                },
                            ];
                        state.events.push("local:settings");
                        return [structuredClone(state.settings)];
                    }
                    if (table === jellyfinDeleteQueue) {
                        if (state.scheduled && joined) {
                            expect([shows, movies]).toContain(joined);
                            const key = joined === shows ? "showId" : "movieId";
                            expect(compiled.sql).toContain(
                                joined === shows
                                    ? '"show_id" is not null'
                                    : '"movie_id" is not null',
                            );
                            return state.queue
                                .filter((entry) => entry[key] !== null)
                                .map((entry) => ({
                                    ...structuredClone(entry),
                                    tmdbId: state.localTmdbId,
                                    title: "Synthetic title",
                                }));
                        }
                        expect(compiled.params).toContain(10);
                        return structuredClone(state.queue);
                    }
                    if (table === jellyfinDeleteExclusions) {
                        if (state.scheduled && "showId" in selection)
                            return state.exclusions.map((entry) => ({
                                ...structuredClone(entry),
                                showId: target.showId,
                                movieId: target.movieId,
                            }));
                        expect(compiled.params).toContain(kind === "movie" ? 7 : 5);
                        return structuredClone(state.exclusions);
                    }
                    if (table === shows || table === movies) {
                        expect(compiled.params).toContain(kind === "movie" ? 7 : 5);
                        return [{ tmdbId: state.localTmdbId, title: "Synthetic title" }];
                    }
                    if (state.scheduled && table === userShowProgress) {
                        if (joined === shows) {
                            expect(compiled.params).toContain(true);
                            expect(compiled.params).toContain("ended");
                            expect(compiled.params).toContain("canceled");
                            return state.admit && kind === "show"
                                ? [{ showId: 5, tmdbId: 100, title: "Synthetic title" }]
                                : [];
                        }
                        return state.admit && kind === "season" ? [{ showId: 5 }] : [];
                    }
                    if (table === episodes) {
                        expect(compiled.params).toContain(5);
                        if (state.scheduled && "seasonTotal" in selection) {
                            expect(query(selection.airedCount).sql).toContain("::date");
                            expect(query(selection.watched).sql).toContain(
                                '"watch_history"."episode_id"',
                            );
                            return [
                                {
                                    showId: 5,
                                    tmdbId: 100,
                                    title: "Synthetic title",
                                    seasonNumber: 1,
                                    seasonTotal: count,
                                    airedCount: count,
                                    watched: state.local.filter((item) => item.watched).length,
                                    lastAirDate:
                                        state.season.episodes
                                            .map((item) => item.air_date)
                                            .sort()
                                            .at(-1) ?? null,
                                },
                            ];
                        }
                        const watched = query(selection.watched);
                        expect(watched.sql).toContain('"watch_history"."user_id"');
                        expect(watched.sql).toContain("'episode'");
                        expect(watched.params).toContain(1);
                        return structuredClone(state.local);
                    }
                    if (table === watchHistory) {
                        expect(compiled.params).toContain("movie");
                        if (state.scheduled && joined === movies)
                            return state.admit && kind === "movie"
                                ? [
                                      {
                                          movieId: 7,
                                          tmdbId: 900,
                                          title: "Synthetic title",
                                          lastWatchedAt: state.latest.toISOString(),
                                      },
                                  ]
                                : [];
                        expect(compiled.params).toContain(7);
                        return [{ latest: new Date(state.latest) }];
                    }
                    throw new Error("Unexpected table, including forbidden metadata cache access");
                });
            return {
                from(value: unknown) {
                    table = value;
                    return this;
                },
                innerJoin(value: unknown) {
                    joined = value;
                    return this;
                },
                leftJoin() {
                    return this;
                },
                where(value: unknown) {
                    predicate = value;
                    return this;
                },
                groupBy() {
                    return this;
                },
                then(
                    resolve: (value: unknown[]) => unknown,
                    reject?: (reason: unknown) => unknown,
                ) {
                    return Promise.resolve().then(rows).then(resolve, reject);
                },
            };
        },
        insert(table: unknown) {
            return {
                values(value: Item) {
                    if (state.scheduled && table === jellyfinDeleteQueue) {
                        return {
                            onConflictDoNothing() {
                                return this;
                            },
                            returning() {
                                return Promise.resolve(
                                    guarded(() => {
                                        expect(value.userId).toBe(1);
                                        expect(value.seasonNumber).toBe(target.seasonNumber);
                                        expect(value.showId ?? null).toBe(target.showId);
                                        expect(value.movieId ?? null).toBe(target.movieId);
                                        if (state.queue.length > 0) return [];
                                        state.queue.push({
                                            id: 10,
                                            showId: target.showId,
                                            movieId: target.movieId,
                                            seasonNumber: target.seasonNumber,
                                        });
                                        state.writes.push("queue-insert");
                                        state.events.push("queue-insert");
                                        return [{ id: 10 }];
                                    }),
                                );
                            },
                        };
                    }
                    return Promise.resolve(
                        guarded(() => {
                            expect(value.userId).toBe(1);
                            if (table === jellyfinDeleteHistory) {
                                state.history.push(structuredClone(value));
                                state.writes.push("audit");
                            } else if (table === jellyfinDeleteExclusions) {
                                state.exclusions.push({
                                    seasonNumber: value.seasonNumber as number | null,
                                    mode: String(value.mode),
                                    deferUntil: value.deferUntil as Date,
                                });
                                state.writes.push("defer");
                            } else throw new Error("Unexpected insert");
                        }),
                    );
                },
            };
        },
        delete(table: unknown) {
            return {
                where(predicate: unknown) {
                    return Promise.resolve(
                        guarded(() => {
                            const compiled = query(predicate);
                            if (table === jellyfinDeleteQueue) {
                                expect(
                                    compiled.params.some(
                                        (value) => value === 10 || value === target.showId,
                                    ),
                                ).toBe(true);
                                state.queue = [];
                                state.writes.push("queue-delete");
                            } else if (table === jellyfinDeleteExclusions) {
                                expect(compiled.sql).toContain('"user_id"');
                                expect(compiled.params).toContain(1);
                                if (state.scheduled && compiled.params.includes("defer")) {
                                    expect(compiled.sql).toContain('"defer_until"');
                                    state.exclusions = state.exclusions.filter(
                                        (entry) =>
                                            entry.mode !== "defer" ||
                                            entry.deferUntil === null ||
                                            entry.deferUntil.getTime() > Date.now(),
                                    );
                                } else {
                                    state.exclusions = [];
                                }
                                state.writes.push("exclusion-delete");
                            } else throw new Error("Unexpected delete");
                        }),
                    );
                },
            };
        },
    };
    io.getDb.mockReturnValue(db);
    io.providerFetch.mockImplementation(
        async ({
            url: value,
            init,
            proxyUrl,
        }: {
            url: string;
            init?: RequestInit;
            proxyUrl?: string;
        }) => {
            const url = guarded(() => {
                const parsed = new URL(value);
                expect(parsed.origin).toBe("https://api.themoviedb.org");
                expect(parsed.searchParams.get("api_key")).toBe("synthetic-tmdb-key");
                expect(init?.method ?? "GET").toBe("GET");
                expect(proxyUrl).toBeUndefined();
                expect(["/3/tv/100", "/3/tv/100/season/1", "/3/movie/900"]).toContain(
                    parsed.pathname,
                );
                return parsed;
            });
            state.metadataPaths.push(url.pathname);
            if (state.providerStatus !== 200)
                return Response.json(
                    { message: "synthetic failure" },
                    { status: state.providerStatus },
                );
            return Response.json(
                structuredClone(
                    url.pathname.endsWith("season/1")
                        ? state.season
                        : url.pathname.includes("/movie/")
                          ? { id: 900 }
                          : state.show,
                ),
            );
        },
    );
    const get = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = guarded(() => {
            expect(typeof input).toBe("string");
            const parsed = new URL(String(input));
            expect(parsed.origin).toBe(cfg.url);
            const coarseLookup =
                state.scheduled &&
                parsed.pathname === "/Items" &&
                parsed.searchParams.get("Fields") === "ProviderIds";
            expect(coarseLookup ? (init?.method ?? "GET") : init?.method).toBe("GET");
            expect(init?.body).toBeUndefined();
            expect(new Headers(init?.headers).get("Authorization")).toContain(
                'Token="fixture-key"',
            );
            expect(parsed.searchParams.has("deleteFiles")).toBe(false);
            return parsed;
        });
        state.getPaths.push(url.pathname + url.search);
        state.events.push("get:" + url.pathname);
        if (
            state.scheduled &&
            url.pathname === "/Items" &&
            url.searchParams.get("Fields") === "ProviderIds"
        ) {
            const items = guarded(() => {
                expect(url.searchParams.get("Limit")).toBe("2000");
                expect(url.searchParams.get("Recursive")).toBe("true");
                expect(JSON.parse(state.settings.libraries)).toContain(
                    url.searchParams.get("ParentId"),
                );
                const type = url.searchParams.get("IncludeItemTypes");
                expect(["Series", "Movie"]).toContain(type);
                if (!state.items.length || url.searchParams.get("ParentId") !== "lib1") return [];
                if (type === "Movie") return kind === "movie" ? state.items : [];
                return kind === "movie" ? [] : [{ Id: "series-1", ProviderIds: { Tmdb: "100" } }];
            });
            return Response.json({ Items: structuredClone(items) });
        }
        if (url.pathname.startsWith("/Users/")) {
            const account = "11111111222233334444555555555555";
            guarded(() => expect(init?.signal).toBeInstanceOf(AbortSignal));
            if (url.pathname === `/Users/${account}`) {
                guarded(() => expect(url.search).toBe(""));
                return Response.json(state.user, { status: state.userStatus });
            }
            const body = guarded(() => {
                expect(url.searchParams.get("Fields")).toBe(FIELDS);
                expect(url.searchParams.get("EnableUserData")).toBe("true");
                const item = state.items.find(
                    (value) => url.pathname === `/Users/${account}/Items/${value.Id}`,
                );
                expect(item).toBeDefined();
                return structuredClone(item!);
            });
            state.afterPlayedGet?.(String(body.Id));
            return Response.json(body);
        }
        if (url.pathname === "/Items" || url.pathname === "/Shows/series-1/Episodes") {
            const { start, items } = guarded(() => {
                expect(url.searchParams.get("Fields")).toBe(FIELDS);
                expect(url.searchParams.get("EnableTotalRecordCount")).toBe("true");
                expect(url.searchParams.get("Limit")).toBe("200");
                const start = Number(url.searchParams.get("StartIndex"));
                expect(Number.isSafeInteger(start) && start >= 0).toBe(true);
                if (url.pathname === "/Items") {
                    const library = url.searchParams.get("ParentId");
                    expect(JSON.parse(state.settings.libraries)).toContain(library);
                    expect(url.searchParams.get("Recursive")).toBe("true");
                    expect(url.searchParams.get("IncludeItemTypes")).toBe(
                        kind === "movie" ? "Movie" : "Series",
                    );
                    return {
                        start,
                        items:
                            library !== "lib1"
                                ? []
                                : kind === "movie"
                                  ? state.items
                                  : [
                                        {
                                            Id: "series-1",
                                            Type: "Series",
                                            IsFolder: true,
                                            ProviderIds: { Tmdb: "100" },
                                        },
                                    ],
                    };
                }
                expect(url.searchParams.has("Season")).toBe(false);
                return { start, items: state.items };
            });
            if (url.searchParams.get("ParentId") === state.failedLibrary)
                return new Response(null, { status: 503 });
            const total = state.corruptLastPage && start > 0 ? items.length + 1 : items.length;
            return Response.json({
                Items: structuredClone(items.slice(start, start + 200)),
                TotalRecordCount: total,
                StartIndex: start,
            });
        }
        const body = guarded(() => {
            expect(url.search).toBe("");
            const item = state.items.find((value) => url.pathname === `/Items/${value.Id}`);
            expect(item).toBeDefined();
            return structuredClone(item!);
        });
        const response = state.leafResponse ? state.leafResponse(body) : body;
        state.afterLeafGet?.(String(body.Id));
        return Response.json(response);
    });
    vi.stubGlobal("fetch", get);
    io.deleteItem.mockImplementation(async (configuration, id) => {
        guarded(() => {
            expect(configuration).toEqual(cfg);
            expect(id === "movie-1" || /^episode-\d+$/.test(id)).toBe(true);
            expect(state.items.some((item) => item.Id === id)).toBe(true);
        });
        state.events.push("delete:" + id);
        if (id === state.failDeleteId) throw new Error("Jellyfin delete failed: 500");
        state.items = state.items.filter((item) => item.Id !== id);
        state.afterDelete?.(id);
    });
    return { state, target, db: db as unknown as Parameters<typeof prepareDeletion>[0], get };
}

async function prepare(f: ReturnType<typeof fixture>, requireEnabled = true) {
    return prepareDeletion(f.db, cfg, 1, JSON.parse(f.state.settings.libraries), f.target, {
        queueId: 10,
        requireEnabled,
    });
}
const deletedIds = () => io.deleteItem.mock.calls.map((call) => call[1]);
const execute = (plan: Awaited<ReturnType<typeof prepareDeletion>>) =>
    executeDeletionPlan(plan, (id) => deleteJellyfinItem(cfg, id));

beforeEach(() => {
    boundaryFailures = [];
    io.getDb.mockReset().mockImplementation(() => {
        throw new Error("No isolated DB fixture installed");
    });
    io.providerFetch.mockReset();
    io.deleteItem.mockReset();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    vi.stubEnv("TMDB_API_KEY", "synthetic-tmdb-key");
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"])
        vi.stubEnv(key, "");
    vi.stubGlobal(
        "fetch",
        vi.fn(() => {
            boundaryFailures.push("unexpected unconfigured fetch");
            throw new Error("Network disabled");
        }),
    );
});
afterEach(() => {
    try {
        expect(boundaryFailures).toEqual([]);
    } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        vi.useRealTimers();
    }
});

function scheduledFixture(kind: "season" | "show" | "movie", count = 2) {
    const f = fixture(kind === "movie" ? 1 : count, kind);
    f.state.scheduled = true;
    return f;
}

describe("scheduled phases with real preflight and isolated I/O", () => {
    it.each(["show", "season", "movie"] as const)(
        "admits %s only after the real bound-user checks",
        async (kind) => {
            const f = scheduledFixture(kind);
            f.state.queue = [];
            f.state.admit = true;
            await expect(runJellyfinAutoDelete()).resolves.toEqual({ deleted: 0, queued: 1 });
            expect(f.state.queue).toEqual([
                {
                    id: 10,
                    showId: f.target.showId,
                    movieId: f.target.movieId,
                    seasonNumber: f.target.seasonNumber,
                },
            ]);
            expect(deletedIds()).toEqual([]);
            expect(f.state.history).toEqual([]);
            const insert = f.state.events.indexOf("queue-insert");
            const userRead = f.state.events.findIndex(
                (event) => event.startsWith("get:/Users/") && event.includes("/Items/"),
            );
            expect(userRead).toBeGreaterThanOrEqual(0);
            expect(insert).toBeGreaterThan(userRead);
            expect(f.state.metadataPaths.length).toBeGreaterThan(0);
        },
    );
    it.each(["show", "season", "movie"] as const)(
        "rejects %s admission despite watched local history when Played is false",
        async (kind) => {
            const f = scheduledFixture(kind);
            f.state.queue = [];
            f.state.admit = true;
            f.state.items[0]!.UserData = { Played: false };
            await expect(runJellyfinAutoDelete()).resolves.toEqual({ deleted: 0, queued: 0 });
            expect(f.state.queue).toEqual([]);
            expect(f.state.writes).not.toContain("queue-insert");
            expect(deletedIds()).toEqual([]);
            expect(
                f.state.getPaths.some(
                    (path) => path.includes("/Users/") && path.includes("/Items/"),
                ),
            ).toBe(true);
        },
    );
    it.each(["show", "season", "movie"] as const)(
        "executes queued %s through real readers and leaf guards",
        async (kind) => {
            const f = scheduledFixture(kind);
            f.state.admit = true;
            await expect(runJellyfinAutoDelete()).resolves.toEqual({ deleted: 1, queued: 0 });
            expect(deletedIds()).toEqual(
                kind === "movie" ? ["movie-1"] : ["episode-1", "episode-2"],
            );
            expect(f.state.items).toEqual([]);
            expect(f.state.queue).toEqual([]);
            expect(f.state.history).toEqual([
                expect.objectContaining({
                    userId: 1,
                    status: "deleted",
                    seasonNumber: f.target.seasonNumber,
                }),
            ]);
            expect(f.state.writes).not.toContain("queue-insert");
            expect(
                f.state.events.filter((event) => event.startsWith("get:/Users/")).length,
            ).toBeGreaterThan(kind === "movie" ? 2 : 4);
        },
    );
    it.each(["show", "season", "movie"] as const)(
        "retains admitted %s on the next run after Played becomes false",
        async (kind) => {
            const f = scheduledFixture(kind);
            f.state.queue = [];
            f.state.admit = true;
            await expect(runJellyfinAutoDelete()).resolves.toEqual({ deleted: 0, queued: 1 });
            vi.setSystemTime(new Date(NOW.getTime() + 24 * 60 * 60 * 1000));
            f.state.items[0]!.UserData = { Played: false };
            await expect(runJellyfinAutoDelete()).resolves.toEqual({ deleted: 0, queued: 0 });
            expect(deletedIds()).toEqual([]);
            expect(f.state.queue).toHaveLength(1);
            expect(f.state.history).toEqual([
                expect.objectContaining({
                    status: "failed",
                    errorMessage: expect.stringContaining("queue entry retained"),
                }),
            ]);
            expect(f.state.exclusions).toEqual([]);
            expect(f.state.writes.filter((event) => event === "queue-insert")).toHaveLength(1);
        },
    );
    it("does not enter either phase for a disabled deletion user", async () => {
        const f = scheduledFixture("season");
        f.state.settings.enabled = false;
        f.state.admit = true;
        await expect(runJellyfinAutoDelete()).resolves.toEqual({ deleted: 0, queued: 0 });
        expect(f.get).not.toHaveBeenCalled();
        expect(io.providerFetch).not.toHaveBeenCalled();
        expect(deletedIds()).toEqual([]);
        expect(f.state.writes).toEqual([]);
        expect(f.state.queue).toHaveLength(1);
    });
    it("retains a queued target without a binding and does not fetch played evidence", async () => {
        const f = scheduledFixture("season");
        f.state.settings.boundUserId = null;
        await expect(runJellyfinAutoDelete()).resolves.toEqual({ deleted: 0, queued: 0 });
        expect(f.state.queue).toHaveLength(1);
        expect(f.state.history[0]).toMatchObject({ status: "failed" });
        expect(deletedIds()).toEqual([]);
        expect(io.providerFetch).not.toHaveBeenCalled();
        expect(f.state.getPaths.some((path) => path.startsWith("/Users/"))).toBe(false);
    });
    it("retains the old twelve-episode queue after a new E16 arrives", async () => {
        const f = scheduledFixture("season", 12);
        f.state.items.push(episode(16));
        await expect(runJellyfinAutoDelete()).resolves.toEqual({ deleted: 0, queued: 0 });
        expect(deletedIds()).toEqual([]);
        expect(f.state.items).toHaveLength(13);
        expect(f.state.queue).toHaveLength(1);
        expect(f.state.history[0]).toMatchObject({ status: "failed" });
    });
    it("stops between leaves when the remaining episode becomes unplayed", async () => {
        const f = scheduledFixture("season");
        f.state.afterDelete = () => {
            f.state.items[0]!.UserData = { Played: false };
        };
        await expect(runJellyfinAutoDelete()).resolves.toEqual({ deleted: 0, queued: 0 });
        expect(deletedIds()).toEqual(["episode-1"]);
        expect(f.state.items.map((item) => item.Id)).toEqual(["episode-2"]);
        expect(f.state.queue).toHaveLength(1);
        expect(f.state.history[0]).toMatchObject({ status: "failed" });
        expect(f.state.exclusions).toEqual([]);
    });
    it("preserves permanent exclusions across scheduled cleanup and both phases", async () => {
        const f = scheduledFixture("season");
        f.state.admit = true;
        f.state.exclusions.push({ seasonNumber: 1, mode: "never", deferUntil: null });
        await expect(runJellyfinAutoDelete()).resolves.toEqual({ deleted: 0, queued: 0 });
        expect(f.state.exclusions).toHaveLength(1);
        expect(f.state.queue).toHaveLength(1);
        expect(deletedIds()).toEqual([]);
        expect(io.providerFetch).not.toHaveBeenCalled();
        expect(f.state.history).toEqual([
            expect.objectContaining({
                userId: 1,
                status: "failed",
                errorMessage: expect.stringContaining("queue entry retained"),
            }),
        ]);
    });
    it.each(["show", "season"] as const)(
        "keeps the seven-day buffer for %s admission",
        async (kind) => {
            const f = scheduledFixture(kind);
            f.state.queue = [];
            f.state.admit = true;
            for (const item of f.state.season.episodes) item.air_date = "2026-10-27";
            await expect(runJellyfinAutoDelete()).resolves.toEqual({ deleted: 0, queued: 0 });
            expect(f.state.queue).toEqual([]);
            expect(deletedIds()).toEqual([]);
        },
    );
    it("keeps the thirty-day movie buffer during admission", async () => {
        const f = scheduledFixture("movie");
        f.state.queue = [];
        f.state.admit = true;
        f.state.latest = new Date(NOW.getTime() - 29 * 24 * 60 * 60 * 1000);
        await expect(runJellyfinAutoDelete()).resolves.toEqual({ deleted: 0, queued: 0 });
        expect(f.state.queue).toEqual([]);
        expect(deletedIds()).toEqual([]);
    });
    it.each(["binding", "enabled", "local-history"] as const)(
        "rejects a %s change during the scheduled played read",
        async (change) => {
            const f = scheduledFixture("season");
            f.state.afterPlayedGet = () => {
                if (change === "binding") f.state.settings.boundUserId = null;
                if (change === "enabled") f.state.settings.enabled = false;
                if (change === "local-history") f.state.local[0]!.watched = false;
            };
            await expect(runJellyfinAutoDelete()).resolves.toEqual({ deleted: 0, queued: 0 });
            expect(deletedIds()).toEqual([]);
            expect(f.state.queue).toHaveLength(1);
            expect(f.state.history[0]).toMatchObject({ status: "failed" });
        },
    );
});

describe("deletion pipeline with real business modules and isolated I/O", () => {
    it("requires both local and bound-user played state before queue immediate deletion", async () => {
        const f = fixture();
        f.state.items[1]!.UserData = { Played: false };
        await expect(deleteQueueEntryNow(1, 10)).resolves.toMatchObject({ status: "failed" });
        expect(deletedIds()).toEqual([]);
        expect(f.state.queue).toHaveLength(1);
        expect(f.state.writes).toEqual(["audit"]);
    });

    it("rejects an unbound user before any metadata or Jellyfin request", async () => {
        const f = fixture();
        f.state.settings.boundUserId = null;
        await expect(deleteQueueEntryNow(1, 10)).resolves.toMatchObject({ status: "failed" });
        expect(f.state.getPaths).toEqual([]);
        expect(f.state.metadataPaths).toEqual([]);
        expect(deletedIds()).toEqual([]);
        expect(f.state.queue).toHaveLength(1);
    });

    it("does not use another user's true Played value", async () => {
        const f = fixture();
        f.state.items[0]!.UserData = { Played: true, UserId: "aaaaaaaa222233334444555555555555" };
        await expect(prepare(f)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(deletedIds()).toEqual([]);
    });

    it.each([403, 404, 500])("retains the queue after bound-account HTTP %s", async (status) => {
        const f = fixture();
        f.state.userStatus = status;
        await expect(deleteQueueEntryNow(1, 10)).resolves.toMatchObject({ status: "failed" });
        expect(f.state.queue).toHaveLength(1);
        expect(f.state.exclusions).toEqual([]);
        expect(deletedIds()).toEqual([]);
    });

    it("blocks a disabled account without falling back to the first account", async () => {
        const f = fixture();
        f.state.user.Policy = { IsDisabled: true };
        await expect(prepare(f)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(f.state.getPaths.some((path) => path === "/Users")).toBe(false);
        expect(deletedIds()).toEqual([]);
    });

    it("checks every remaining user's played state before deleting even the first leaf", async () => {
        const f = fixture();
        const plan = await prepare(f);
        f.state.items[1]!.UserData = { Played: false };
        await expect(execute(plan)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(deletedIds()).toEqual([]);
    });

    it("stops remaining leaves when played state is revoked between mock deletes", async () => {
        const f = fixture();
        const plan = await prepare(f);
        f.state.afterDelete = () => {
            f.state.items[0]!.UserData = { Played: false };
        };
        await expect(execute(plan)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(deletedIds()).toEqual(["episode-1"]);
        expect(f.state.items.map((value) => value.Id)).toEqual(["episode-2"]);
    });

    it("rechecks the binding after a user-specific item GET", async () => {
        const f = fixture();
        const plan = await prepare(f);
        f.state.afterPlayedGet = () => {
            f.state.settings.boundUserId = null;
        };
        await expect(execute(plan)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(deletedIds()).toEqual([]);
    });

    it("keeps a movie whose bound account does not mark it played", async () => {
        const f = fixture(1, "movie");
        f.state.items[0]!.UserData = { Played: false };
        await expect(prepare(f)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(deletedIds()).toEqual([]);
    });

    it("connects fresh metadata, paging, fingerprints, evidence and per-leaf execution", async () => {
        for (const fn of [
            prepareDeletion,
            executeDeletionPlan,
            planShowLeafDeletion,
            fetchJellyfinDeletionEpisodes,
            getTmdbShowForDeletion,
            jellyfinFetch,
            deleteQueueEntryNow,
        ])
            expect(vi.isMockFunction(fn)).toBe(false);
        expect(vi.isMockFunction(deleteJellyfinItem)).toBe(true);
        const f = fixture();
        const plan = await prepare(f);
        expect(plan.leaves.every((leaf) => /^[a-f0-9]{64}$/.test(leaf.fingerprint))).toBe(true);
        await expect(execute(plan)).resolves.toBe(2);
        expect(deletedIds()).toEqual(["episode-1", "episode-2"]);
        expect(f.state.items).toEqual([]);
        expect(f.state.metadataPaths).toEqual(["/3/tv/100", "/3/tv/100/season/1"]);
        expect(f.state.getPaths.filter((path) => path.startsWith("/Shows/"))).toHaveLength(3);
        expect(f.state.events.indexOf("get:/Items/episode-2")).toBeGreaterThan(
            f.state.events.indexOf("delete:episode-1"),
        );
    });

    it("connects the queue immediate entrypoint and records success only after all leaves", async () => {
        const f = fixture(2, "show");
        await expect(deleteQueueEntryNow(1, 10)).resolves.toMatchObject({ status: "deleted" });
        expect(deletedIds()).toEqual(["episode-1", "episode-2"]);
        expect(f.state.history).toEqual([
            expect.objectContaining({ userId: 1, status: "deleted", seasonNumber: null }),
        ]);
        expect(f.state.queue).toEqual([]);
    });

    it("retains the queue and audits failure for the old twelve episodes plus new E16", async () => {
        const f = fixture(12);
        f.state.items.push(episode(16));
        await expect(deleteQueueEntryNow(1, 10)).resolves.toMatchObject({ status: "failed" });
        expect(deletedIds()).toEqual([]);
        expect(f.state.queue).toHaveLength(1);
        expect(f.state.history).toEqual([
            expect.objectContaining({
                status: "failed",
                errorMessage: "Jellyfin deletion blocked by safety checks; queue entry retained",
            }),
        ]);
        expect(f.state.writes).toEqual(["audit"]);
    });

    it("does not mistake a metadata 503 for a DELETE 500 or read stale cache", async () => {
        const f = fixture();
        f.state.providerStatus = 503;
        await expect(deleteQueueEntryNow(1, 10)).resolves.toMatchObject({ status: "failed" });
        expect(deletedIds()).toEqual([]);
        expect(f.state.queue).toHaveLength(1);
        expect(f.state.exclusions).toEqual([]);
        expect(f.state.getPaths).toEqual([]);
        expect(f.state.writes).toEqual(["audit"]);
    });

    it("rejects a failed second library even after finding the target in the first", async () => {
        const f = fixture();
        f.state.settings.libraries = '["lib1","lib2"]';
        f.state.failedLibrary = "lib2";
        await expect(prepare(f)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(f.state.getPaths).toHaveLength(2);
        expect(deletedIds()).toEqual([]);
    });

    it("uses all inventory pages before validating metadata and local episode identities", async () => {
        const f = fixture(201);
        const plan = await prepare(f);
        expect(plan.leaves).toHaveLength(201);
        expect(f.state.getPaths.filter((path) => path.startsWith("/Shows/"))).toHaveLength(2);
        expect(f.state.getPaths.some((path) => path.includes("StartIndex=200"))).toBe(true);
        expect(deletedIds()).toEqual([]);
    });

    it("refuses a later page whose total changes rather than accepting the first page", async () => {
        const f = fixture(201);
        f.state.corruptLastPage = true;
        await expect(prepare(f)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(deletedIds()).toEqual([]);
    });

    it("rejects a stable-coordinate local identity that disagrees with fresh metadata", async () => {
        const f = fixture();
        f.state.local[1]!.tmdbId = 99999;
        await expect(prepare(f)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(deletedIds()).toEqual([]);
    });

    it("rejects missing media-source evidence before constructing an executable plan", async () => {
        const f = fixture();
        delete f.state.items[0]!.MediaSources;
        await expect(prepare(f)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(deletedIds()).toEqual([]);
    });

    it("rejects a continuing show even when all currently known episodes qualify", async () => {
        const f = fixture(2, "show");
        f.state.show.status = "Returning Series";
        await expect(prepare(f)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(deletedIds()).toEqual([]);
    });

    it("detects a fingerprint change in the final single-leaf response", async () => {
        const f = fixture();
        const plan = await prepare(f);
        f.state.leafResponse = (item) => ({ ...item, DateCreated: "2026-10-02T00:00:00.000Z" });
        await expect(execute(plan)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(deletedIds()).toEqual([]);
    });

    it("rechecks exclusions inserted during the final single-leaf GET", async () => {
        const f = fixture();
        const plan = await prepare(f);
        f.state.afterLeafGet = () =>
            f.state.exclusions.push({ seasonNumber: 1, mode: "never", deferUntil: null });
        await expect(execute(plan)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(deletedIds()).toEqual([]);
    });

    it("rejects inventory growth after preparation without extending the fixed plan", async () => {
        const f = fixture();
        const plan = await prepare(f);
        f.state.items.push(episode(3));
        await expect(execute(plan)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(plan.leaves.map((leaf) => leaf.id)).toEqual(["episode-1", "episode-2"]);
        expect(deletedIds()).toEqual([]);
    });

    it("stops remaining leaves after a new episode arrives between mock deletions", async () => {
        const f = fixture();
        const plan = await prepare(f);
        f.state.afterDelete = () => f.state.items.push(episode(3));
        await expect(execute(plan)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(deletedIds()).toEqual(["episode-1"]);
        expect(f.state.items.map((item) => item.Id)).toEqual(["episode-2", "episode-3"]);
    });

    it.each(["watched", "cancel", "exclude", "disable", "library", "key", "identity"])(
        "rechecks local %s changes before the first deletion",
        async (change) => {
            const f = fixture();
            const plan = await prepare(f);
            if (change === "watched") f.state.local[0]!.watched = false;
            if (change === "cancel") f.state.queue = [];
            if (change === "exclude")
                f.state.exclusions.push({ seasonNumber: 1, mode: "never", deferUntil: null });
            if (change === "disable") f.state.settings.enabled = false;
            if (change === "library") f.state.settings.libraries = '["other-library"]';
            if (change === "key") f.state.settings.key = "rotated";
            if (change === "identity") f.state.localTmdbId = 200;
            await expect(execute(plan)).rejects.toBeInstanceOf(DeleteSafetyError);
            expect(deletedIds()).toEqual([]);
        },
    );

    it("expires the proof during the final leaf GET", async () => {
        const f = fixture();
        const plan = await prepare(f);
        f.state.afterLeafGet = () => vi.setSystemTime(NOW.getTime() + DELETE_PROOF_MAX_AGE_MS);
        await expect(execute(plan)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(deletedIds()).toEqual([]);
    });

    it("keeps manual execution's enabled-flag exception without bypassing safety checks", async () => {
        const f = fixture();
        f.state.settings.enabled = false;
        await expect(prepare(f)).rejects.toBeInstanceOf(DeleteSafetyError);
        await expect(deleteQueueEntryNow(1, 10)).resolves.toMatchObject({ status: "deleted" });
        expect(deletedIds()).toEqual(["episode-1", "episode-2"]);
    });

    it("preserves the existing real-DELETE-error classification after partial mock success", async () => {
        const f = fixture();
        f.state.failDeleteId = "episode-2";
        await expect(deleteQueueEntryNow(1, 10)).resolves.toMatchObject({ status: "failed" });
        expect(deletedIds()).toEqual(["episode-1", "episode-2"]);
        expect(f.state.items.map((item) => item.Id)).toEqual(["episode-2"]);
        expect(f.state.history[0]).toMatchObject({ status: "failed" });
        expect(f.state.exclusions[0]).toMatchObject({ mode: "defer" });
        expect(f.state.queue).toEqual([]);
    });

    it("validates an old watched movie through the same real reader and executor chain", async () => {
        const f = fixture(1, "movie");
        await expect(execute(await prepare(f))).resolves.toBe(1);
        expect(deletedIds()).toEqual(["movie-1"]);
        expect(f.state.metadataPaths).toEqual(["/3/movie/900"]);
    });

    it("rejects a movie rewatch observed after preparation", async () => {
        const f = fixture(1, "movie");
        const plan = await prepare(f);
        f.state.latest = new Date(NOW);
        await expect(execute(plan)).rejects.toBeInstanceOf(DeleteSafetyError);
        expect(deletedIds()).toEqual([]);
    });
});
