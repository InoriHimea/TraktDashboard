import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchJellyfinCollectionInventory } from "../services/jellyfin.js";

afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

describe("fetchJellyfinCollectionInventory", () => {
    it("paginates item types and resolves episode series identities from Series TMDB IDs", async () => {
        const fetchMock = vi.fn(async (input: string | URL | Request) => {
            const url = new URL(String(input));
            if (url.pathname === "/Users") {
                return new Response(JSON.stringify([{ Id: "user-1", Name: "Inori" }]), {
                    status: 200,
                });
            }
            const type = url.searchParams.get("IncludeItemTypes");
            const offset = Number(url.searchParams.get("StartIndex"));
            if (type === "Series") {
                return new Response(
                    JSON.stringify({
                        Items: [{ Id: "series-1", Type: "Series", ProviderIds: { Tmdb: "100" } }],
                        TotalRecordCount: 1,
                    }),
                    { status: 200 },
                );
            }
            if (type === "Episode") {
                return new Response(
                    JSON.stringify({
                        Items:
                            offset === 0
                                ? [
                                      {
                                          Id: "episode-1",
                                          Type: "Episode",
                                          SeriesId: "series-1",
                                          ParentIndexNumber: 0,
                                          IndexNumber: 1,
                                          ProviderIds: { Tmdb: "9999" },
                                          DateCreated: "2026-01-01T00:00:00Z",
                                          MediaSources: [
                                              {
                                                  Container: "mkv",
                                                  MediaStreams: [{ Type: "Video", Height: 1080 }],
                                              },
                                          ],
                                      },
                                  ]
                                : [
                                      {
                                          Id: "episode-2",
                                          Type: "Episode",
                                          SeriesId: "series-1",
                                          ParentIndexNumber: 0,
                                          IndexNumber: 2,
                                      },
                                  ],
                        TotalRecordCount: 2,
                    }),
                    { status: 200 },
                );
            }
            return new Response(
                JSON.stringify({
                    Items: [
                        { Id: "movie-1", Type: "Movie", ProviderIds: {} },
                        {
                            Id: "boxset-1",
                            Type: "BoxSet",
                            Path: "/collections/xxx [boxset]",
                            ProviderIds: { Tmdb: "39199" },
                        },
                    ],
                    TotalRecordCount: 2,
                }),
                { status: 200 },
            );
        });
        vi.stubGlobal("fetch", fetchMock);

        const result = await fetchJellyfinCollectionInventory({
            url: "http://jellyfin",
            apiKey: "test",
        });

        expect(result.seriesTmdbByJellyfinId.get("series-1")).toBe(100);
        expect(result.episodes.map((item) => item.id)).toEqual(["episode-1", "episode-2"]);
        expect(result.episodes[0]).toMatchObject({
            seriesId: "series-1",
            seasonNumber: 0,
            episodeNumber: 1,
            tmdbId: 9999,
            mediaSources: [{ container: "mkv", mediaStreams: [{ type: "Video", height: 1080 }] }],
        });
        expect(result.movies[0].tmdbId).toBeNull();
        expect(result.movies).toHaveLength(1);
        expect(fetchMock).toHaveBeenCalledTimes(5);
        const itemCalls = fetchMock.mock.calls.map((call) => new URL(String(call[0])));
        const episodeOffsets = itemCalls
            .filter((url) => url.searchParams.get("IncludeItemTypes") === "Episode")
            .map((url) => url.searchParams.get("StartIndex"));
        expect(episodeOffsets).toEqual(["0", "1"]);
        expect(itemCalls[0].pathname).toBe("/Users");
        for (const url of itemCalls.slice(1)) {
            expect(url.searchParams.get("UserId")).toBe("user-1");
        }
        expect(itemCalls[1].searchParams.get("Fields")).toBe(
            "ProviderIds,MediaSources,DateCreated",
        );
    });

    it("honors JELLYFIN_USER when picking the user view to query", async () => {
        vi.stubEnv("JELLYFIN_USER", "Secondary");
        const fetchMock = vi.fn(async (input: string | URL | Request) => {
            const url = new URL(String(input));
            if (url.pathname === "/Users") {
                return new Response(
                    JSON.stringify([
                        { Id: "user-1", Name: "Inori" },
                        { Id: "user-2", Name: "Secondary" },
                    ]),
                    { status: 200 },
                );
            }
            return new Response(JSON.stringify({ Items: [], TotalRecordCount: 0 }), {
                status: 200,
            });
        });
        vi.stubGlobal("fetch", fetchMock);

        const result = await fetchJellyfinCollectionInventory({
            url: "http://jellyfin",
            apiKey: "test",
        });

        expect(result.episodes).toEqual([]);
        const itemCalls = fetchMock.mock.calls.map((call) => new URL(String(call[0])));
        const userIds = itemCalls
            .filter((url) => url.pathname === "/Items")
            .map((url) => url.searchParams.get("UserId"));
        expect(userIds).toEqual(["user-2", "user-2", "user-2"]);
    });

    it("rejects a truncated page rather than reporting a partial inventory", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: string | URL | Request) => {
                const url = new URL(String(input));
                if (url.pathname === "/Users") {
                    return new Response(JSON.stringify([{ Id: "user-1", Name: "Inori" }]), {
                        status: 200,
                    });
                }
                const isFirstPage = url.searchParams.get("StartIndex") === "0";
                return new Response(
                    JSON.stringify({
                        Items: isFirstPage ? [{ Id: "series-1", Type: "Series" }] : [],
                        TotalRecordCount: 2,
                    }),
                    { status: 200 },
                );
            }),
        );

        await expect(
            fetchJellyfinCollectionInventory({ url: "http://jellyfin", apiKey: "test" }),
        ).rejects.toThrow("pagination stopped");
    });

    it("fails the inventory before any writes when a Jellyfin page fails", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: string | URL | Request) => {
                if (new URL(String(input)).pathname === "/Users") {
                    return new Response(JSON.stringify([{ Id: "user-1", Name: "Inori" }]), {
                        status: 200,
                    });
                }
                return new Response("failure", { status: 503 });
            }),
        );

        await expect(
            fetchJellyfinCollectionInventory({ url: "http://jellyfin", apiKey: "test" }),
        ).rejects.toThrow("Jellyfin collection");
    });

    it("fails when Jellyfin exposes no users to scope the view with", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                return new Response(JSON.stringify([]), { status: 200 });
            }),
        );

        await expect(
            fetchJellyfinCollectionInventory({ url: "http://jellyfin", apiKey: "test" }),
        ).rejects.toThrow("no users");
    });
});
