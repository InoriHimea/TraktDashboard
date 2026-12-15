import { beforeEach, describe, expect, it, vi } from "vitest";
import { encryptToken } from "../lib/encrypt.js";

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------

const dbMockState = vi.hoisted(() => ({ db: null as unknown }));
const traktMockState = vi.hoisted(() => ({ client: null as unknown }));
const jellyfinMockState = vi.hoisted(() => ({ fetchJellyfinCollectionInventory: vi.fn() }));
const tmdbMockState = vi.hoisted(() => ({
    getTmdbShow: vi.fn(),
    getTmdbSeason: vi.fn(),
    getTmdbMovie: vi.fn(),
}));

vi.mock("@trakt-dashboard/db", async () => {
    const actual =
        await vi.importActual<typeof import("@trakt-dashboard/db")>("@trakt-dashboard/db");
    return { ...actual, getDb: () => dbMockState.db };
});

vi.mock("../services/trakt.js", () => ({
    getTraktClient: () => traktMockState.client,
}));

vi.mock("../services/jellyfin.js", () => jellyfinMockState);
vi.mock("../services/tmdb.js", () => tmdbMockState);

// ---------------------------------------------------------------------------
// DB builder stubs — plain sequential FIFO select queue (call order per
// scenario is fixed and spelled out per test); captured insert/update values
// so assertions can inspect what would have been persisted.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
type RowsResult = Row[];

class ChainBuilder implements PromiseLike<RowsResult> {
    constructor(
        private _result: RowsResult,
        private onValues?: (v: unknown) => void,
        private onSet?: (v: unknown) => void,
    ) {}
    from() {
        return this;
    }
    where() {
        return this;
    }
    limit() {
        return this;
    }
    onConflictDoUpdate() {
        return this;
    }
    onConflictDoNothing() {
        return this;
    }
    values(v: unknown) {
        this.onValues?.(v);
        return this;
    }
    set(v: unknown) {
        this.onSet?.(v);
        return this;
    }
    then<T1 = RowsResult, T2 = never>(
        ok?: ((value: RowsResult) => T1 | PromiseLike<T1>) | null,
        fail?: ((reason: unknown) => T2 | PromiseLike<T2>) | null,
    ): Promise<T1 | T2> {
        return Promise.resolve(this._result).then(ok, fail);
    }
}

function createMockDb(selects: RowsResult[] = []) {
    const state = { selects: [...selects] };
    const insertedValues: unknown[] = [];
    const updatedValues: unknown[] = [];
    const db = {
        select: vi.fn(() => new ChainBuilder(state.selects.shift() ?? [])),
        insert: vi.fn(() => new ChainBuilder([], (v) => insertedValues.push(v))),
        update: vi.fn(() => new ChainBuilder([], undefined, (v) => updatedValues.push(v))),
        delete: vi.fn(() => new ChainBuilder([])),
        execute: vi.fn().mockResolvedValue([]),
        transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(db)),
        __state: state,
        __insertedValues: insertedValues,
        __updatedValues: updatedValues,
    };
    return db;
}

function createMockTrakt(overrides: Record<string, unknown> = {}) {
    return {
        getWatchlistShows: vi.fn().mockResolvedValue([]),
        getWatchlistMovies: vi.fn().mockResolvedValue([]),
        getRatingsShows: vi.fn().mockResolvedValue([]),
        getRatingsMovies: vi.fn().mockResolvedValue([]),
        getCollectionShows: vi.fn().mockResolvedValue([]),
        getCollectionMovies: vi.fn().mockResolvedValue([]),
        ...overrides,
    };
}

// ---------------------------------------------------------------------------
// Import under test
// ---------------------------------------------------------------------------

const {
    syncWatchlist,
    syncRatings,
    syncUserCollection,
    jellyfinCollectionSpecs,
    syncCollectionFromJellyfin,
} = await import("../services/sync.js");

const USER_ID = 7;

beforeEach(() => {
    dbMockState.db = createMockDb();
    traktMockState.client = createMockTrakt();
    jellyfinMockState.fetchJellyfinCollectionInventory.mockReset();
    tmdbMockState.getTmdbShow.mockReset();
    tmdbMockState.getTmdbSeason.mockReset();
    tmdbMockState.getTmdbMovie.mockReset();
});

describe("jellyfinCollectionSpecs", () => {
    it("normalizes Jellyfin media streams to Collection values", () => {
        expect(
            jellyfinCollectionSpecs({
                id: "episode-1",
                type: "Episode",
                seriesId: "series-1",
                seasonNumber: 1,
                episodeNumber: 1,
                tmdbId: null,
                dateCreated: null,
                mediaSources: [
                    {
                        container: "mkv",
                        mediaStreams: [
                            {
                                type: "Video",
                                height: 2160,
                                videoRangeType: "Dolby Vision HDR10",
                            },
                            {
                                type: "Audio",
                                codec: "truehd",
                                channelLayout: "7.1.4 Atmos",
                                channels: 8,
                            },
                        ],
                    },
                ],
            }),
        ).toEqual({
            mediaFormat: "digital",
            resolution: "uhd_4k",
            hdr: "dolby_vision",
            audio: "dolby_atmos",
            audioChannels: "7.1",
        });
    });
    it("chooses the playable media source when the first source lacks streams", () => {
        expect(
            jellyfinCollectionSpecs({
                id: "movie-1",
                type: "Movie",
                seriesId: null,
                seasonNumber: null,
                episodeNumber: null,
                tmdbId: 200,
                dateCreated: null,
                mediaSources: [
                    { container: "mkv", mediaStreams: [] },
                    {
                        container: "mp4",
                        mediaStreams: [{ type: "Video", height: 1080 }],
                    },
                ],
            }),
        ).toMatchObject({ mediaFormat: "digital", resolution: "hd_1080p" });
    });
    it("recognizes Jellyfin DOVI video range as Dolby Vision", () => {
        expect(
            jellyfinCollectionSpecs({
                id: "movie-dovi",
                type: "Movie",
                seriesId: null,
                seasonNumber: null,
                episodeNumber: null,
                tmdbId: 200,
                dateCreated: null,
                mediaSources: [{ mediaStreams: [{ type: "Video", videoRangeType: "DOVI" }] }],
            }).hdr,
        ).toBe("dolby_vision");
    });
});

describe("syncCollectionFromJellyfin", () => {
    it("returns unconfigured without contacting Jellyfin when credentials are absent", async () => {
        dbMockState.db = createMockDb([[]]);

        await expect(syncCollectionFromJellyfin(USER_ID)).resolves.toEqual({
            added: 0,
            updated: 0,
            skipped: 0,
            configured: false,
        });
        expect(jellyfinMockState.fetchJellyfinCollectionInventory).not.toHaveBeenCalled();
    });

    it("skips an API key encrypted with an obsolete secret without touching Collection", async () => {
        const db = createMockDb([
            [
                {
                    jellyfinUrl: "http://jellyfin",
                    jellyfinApiKey: encryptToken("old-test-key", "obsolete-secret"),
                },
            ],
        ]);
        dbMockState.db = db;
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            expect(await syncCollectionFromJellyfin(USER_ID)).toEqual({
                added: 0,
                updated: 0,
                skipped: 0,
                configured: false,
            });
            expect(jellyfinMockState.fetchJellyfinCollectionInventory).not.toHaveBeenCalled();
            expect(db.transaction).not.toHaveBeenCalled();
        } finally {
            warn.mockRestore();
        }
    });

    it("adds a show header, its episode, and a movie while skipping unknown local media", async () => {
        jellyfinMockState.fetchJellyfinCollectionInventory.mockResolvedValue({
            seriesTmdbByJellyfinId: new Map([["series-1", 100]]),
            episodes: [
                {
                    id: "episode-1",
                    type: "Episode",
                    seriesId: "series-1",
                    seasonNumber: 1,
                    episodeNumber: 2,
                    tmdbId: null,
                    dateCreated: new Date("2026-01-01T00:00:00.000Z"),
                    mediaSources: [],
                },
                {
                    id: "episode-unknown",
                    type: "Episode",
                    seriesId: "missing-series",
                    seasonNumber: 1,
                    episodeNumber: 1,
                    tmdbId: null,
                    dateCreated: null,
                    mediaSources: [],
                },
            ],
            movies: [
                {
                    id: "movie-1",
                    type: "Movie",
                    seriesId: null,
                    seasonNumber: null,
                    episodeNumber: null,
                    tmdbId: 200,
                    dateCreated: new Date("2026-01-02T00:00:00.000Z"),
                    mediaSources: [],
                },
            ],
        });
        const db = createMockDb([
            [{ jellyfinUrl: "http://jellyfin", jellyfinApiKey: "plain-test-key" }],
            [{ id: 11, tmdbId: 100 }],
            [{ id: 22, tmdbId: 200 }],
            [{ id: 101, showId: 11, seasonNumber: 1, episodeNumber: 2 }],
            [{ id: 11, tmdbId: 100 }],
            [{ id: 22, tmdbId: 200 }],
            [{ id: 101, showId: 11, seasonNumber: 1, episodeNumber: 2 }],
            [],
            [],
            [],
        ]);
        dbMockState.db = db;

        const result = await syncCollectionFromJellyfin(USER_ID);

        expect(result).toEqual({ added: 3, updated: 0, skipped: 1, configured: true });
        expect(db.__insertedValues).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ mediaType: "show", showId: 11 }),
                expect.objectContaining({
                    mediaType: "episode",
                    showId: 11,
                    season: 1,
                    episode: 2,
                }),
                expect.objectContaining({ mediaType: "movie", movieId: 22 }),
            ]),
        );
    });

    it("uses a unique episode TMDB ID within its series when Jellyfin numbers are missing", async () => {
        jellyfinMockState.fetchJellyfinCollectionInventory.mockResolvedValue({
            seriesTmdbByJellyfinId: new Map([["series-1", 100]]),
            episodes: [
                {
                    id: "missing-numbers",
                    type: "Episode",
                    seriesId: "series-1",
                    seasonNumber: null,
                    episodeNumber: null,
                    tmdbId: 302,
                    dateCreated: null,
                    mediaSources: [],
                },
            ],
            movies: [],
        });
        const db = createMockDb([
            [{ jellyfinUrl: "http://jellyfin", jellyfinApiKey: "plain-test-key" }],
            [{ id: 11, tmdbId: 100 }],
            [{ showId: 11, tmdbId: 302, seasonNumber: 1, episodeNumber: 2 }],
            [{ id: 11, tmdbId: 100 }],
            [{ showId: 11, tmdbId: 302, seasonNumber: 1, episodeNumber: 2 }],
            [],
            [],
        ]);
        dbMockState.db = db;
        expect(await syncCollectionFromJellyfin(USER_ID)).toEqual({
            added: 2,
            updated: 0,
            skipped: 0,
            configured: true,
        });
        expect(db.__insertedValues).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    mediaType: "episode",
                    showId: 11,
                    season: 1,
                    episode: 2,
                }),
            ]),
        );
    });

    it("rejects ambiguous episode TMDB IDs rather than guessing a season", async () => {
        jellyfinMockState.fetchJellyfinCollectionInventory.mockResolvedValue({
            seriesTmdbByJellyfinId: new Map([["series-1", 100]]),
            episodes: [
                {
                    id: "ambiguous",
                    type: "Episode",
                    seriesId: "series-1",
                    seasonNumber: null,
                    episodeNumber: null,
                    tmdbId: 302,
                    dateCreated: null,
                    mediaSources: [],
                },
            ],
            movies: [],
        });
        const duplicates = [
            { showId: 11, tmdbId: 302, seasonNumber: 1, episodeNumber: 2 },
            { showId: 11, tmdbId: 302, seasonNumber: 2, episodeNumber: 3 },
        ];
        const db = createMockDb([
            [{ jellyfinUrl: "http://jellyfin", jellyfinApiKey: "plain-test-key" }],
            [{ id: 11, tmdbId: 100 }],
            duplicates,
            [{ id: 11, tmdbId: 100 }],
            duplicates,
        ]);
        dbMockState.db = db;
        expect(await syncCollectionFromJellyfin(USER_ID)).toEqual({
            added: 0,
            updated: 0,
            skipped: 1,
            configured: true,
        });
        expect(db.insert).not.toHaveBeenCalled();
    });

    it("merges later episode files without duplicating the show or episode rows", async () => {
        const episode = {
            id: "episode-1",
            type: "Episode",
            seriesId: "series-1",
            seasonNumber: 1,
            episodeNumber: 2,
            tmdbId: null,
            dateCreated: null,
            mediaSources: [],
        };
        jellyfinMockState.fetchJellyfinCollectionInventory.mockResolvedValue({
            seriesTmdbByJellyfinId: new Map([["series-1", 100]]),
            episodes: [
                episode,
                {
                    ...episode,
                    id: "episode-2",
                    mediaSources: [
                        {
                            container: "mkv",
                            mediaStreams: [
                                { type: "Video", height: 2160, videoRangeType: "DOVI" },
                                { type: "Audio", codec: "flac", channels: 2 },
                            ],
                        },
                    ],
                },
            ],
            movies: [],
        });
        const db = createMockDb([
            [{ jellyfinUrl: "http://jellyfin", jellyfinApiKey: "plain-test-key" }],
            [{ id: 11, tmdbId: 100 }],
            [{ showId: 11, seasonNumber: 1, episodeNumber: 2 }],
            [{ id: 11, tmdbId: 100 }],
            [{ showId: 11, seasonNumber: 1, episodeNumber: 2 }],
            [],
            [],
        ]);
        dbMockState.db = db;

        expect(await syncCollectionFromJellyfin(USER_ID)).toEqual({
            added: 2,
            updated: 0,
            skipped: 0,
            configured: true,
        });
        expect(db.__insertedValues).toHaveLength(2);
        for (const value of db.__insertedValues as Array<Record<string, unknown>>) {
            expect(value).toMatchObject({
                resolution: "uhd_4k",
                hdr: "dolby_vision",
                audio: "flac",
            });
        }
    });

    it("deduplicates multiple Jellyfin files for the same local movie", async () => {
        const movie = {
            id: "movie-1",
            type: "Movie",
            seriesId: null,
            seasonNumber: null,
            episodeNumber: null,
            tmdbId: 200,
            dateCreated: null,
            mediaSources: [],
        };
        jellyfinMockState.fetchJellyfinCollectionInventory.mockResolvedValue({
            seriesTmdbByJellyfinId: new Map(),
            episodes: [],
            movies: [
                movie,
                {
                    ...movie,
                    id: "movie-2",
                    mediaSources: [
                        {
                            container: "mkv",
                            mediaStreams: [
                                { type: "Video", height: 2160, videoRangeType: "HDR10" },
                            ],
                        },
                    ],
                },
            ],
        });
        const db = createMockDb([
            [{ jellyfinUrl: "http://jellyfin", jellyfinApiKey: "plain-test-key" }],
            [{ id: 22, tmdbId: 200 }],
            [{ id: 22, tmdbId: 200 }],
            [],
        ]);
        dbMockState.db = db;

        expect(await syncCollectionFromJellyfin(USER_ID)).toEqual({
            added: 1,
            updated: 0,
            skipped: 0,
            configured: true,
        });
        expect(db.__insertedValues).toHaveLength(1);
        expect(db.__insertedValues[0]).toMatchObject({
            resolution: "uhd_4k",
            hdr: "hdr10",
        });
        expect(db.execute).toHaveBeenCalledTimes(1);
        expect(db.transaction).toHaveBeenCalledTimes(1);
    });

    it("creates TMDB metadata for new Jellyfin media before adding local Collection rows", async () => {
        jellyfinMockState.fetchJellyfinCollectionInventory.mockResolvedValue({
            seriesTmdbByJellyfinId: new Map([["series-1", 100]]),
            episodes: [
                {
                    id: "episode-1",
                    type: "Episode",
                    seriesId: "series-1",
                    seasonNumber: 1,
                    episodeNumber: 2,
                    tmdbId: 999,
                    dateCreated: null,
                    mediaSources: [],
                },
            ],
            movies: [
                {
                    id: "movie-1",
                    type: "Movie",
                    seriesId: null,
                    seasonNumber: null,
                    episodeNumber: null,
                    tmdbId: 200,
                    dateCreated: null,
                    mediaSources: [],
                },
            ],
        });
        tmdbMockState.getTmdbShow.mockResolvedValue({
            id: 100,
            name: "New Show",
            original_name: "New Show",
            original_language: "ja",
            overview: "Overview",
            status: "Ended",
            first_air_date: "2025-01-01",
            networks: [],
            genres: [],
            number_of_episodes: 12,
            number_of_seasons: 1,
            poster_path: "/show.jpg",
            backdrop_path: null,
            translations: {
                translations: [{ iso_639_1: "zh", data: { name: "新剧", overview: "中文介绍" } }],
            },
        });
        tmdbMockState.getTmdbSeason.mockResolvedValue({
            season_number: 1,
            episodes: [
                {
                    id: 302,
                    episode_number: 2,
                    name: "Episode 2",
                    overview: "Details",
                    runtime: 24,
                    air_date: "2025-01-02",
                    still_path: "/ep.jpg",
                },
                {
                    id: 303,
                    episode_number: 3,
                    name: "Episode 3",
                    overview: "Not collected",
                    runtime: 24,
                    air_date: "2025-01-03",
                    still_path: null,
                },
            ],
        });
        tmdbMockState.getTmdbMovie.mockResolvedValue({
            id: 200,
            title: "New Movie",
            overview: "Movie details",
            release_date: "2025-04-01",
            runtime: 100,
            poster_path: "/movie.jpg",
            backdrop_path: null,
            imdb_id: null,
            genres: [],
        });
        const db = createMockDb([
            [{ jellyfinUrl: "http://jellyfin", jellyfinApiKey: "plain-test-key" }],
            [],
            [],
            [{ id: 11, tmdbId: 100 }],
            [{ id: 31 }],
            [{ id: 22, tmdbId: 200 }],
            [{ id: 101, showId: 11, seasonNumber: 1, episodeNumber: 2 }],
            [],
            [],
            [],
        ]);
        dbMockState.db = db;

        expect(await syncCollectionFromJellyfin(USER_ID)).toEqual({
            added: 3,
            updated: 0,
            skipped: 0,
            configured: true,
        });
        expect(db.__insertedValues).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ tmdbId: 100, title: "New Show", translatedName: "新剧" }),
                expect.objectContaining({ tmdbId: 200, title: "New Movie" }),
                expect.objectContaining({ showId: 11, seasonNumber: 1 }),
                expect.objectContaining({
                    showId: 11,
                    seasonNumber: 1,
                    episodeNumber: 2,
                    tmdbId: 302,
                }),
                expect.objectContaining({ mediaType: "show", showId: 11 }),
                expect.objectContaining({
                    mediaType: "episode",
                    showId: 11,
                    season: 1,
                    episode: 2,
                }),
                expect.objectContaining({ mediaType: "movie", movieId: 22 }),
            ]),
        );
        expect(db.__insertedValues).not.toEqual(
            expect.arrayContaining([expect.objectContaining({ episodeNumber: 3 })]),
        );
        expect(tmdbMockState.getTmdbShow).toHaveBeenCalledWith(100, undefined, USER_ID);
        expect(tmdbMockState.getTmdbSeason).toHaveBeenCalledWith(100, 1, undefined, USER_ID);
    });

    it("skips unmatched TMDB metadata without writing new media rows", async () => {
        jellyfinMockState.fetchJellyfinCollectionInventory.mockResolvedValue({
            seriesTmdbByJellyfinId: new Map([["series-1", 100]]),
            episodes: [
                {
                    id: "ep",
                    type: "Episode",
                    seriesId: "series-1",
                    seasonNumber: 1,
                    episodeNumber: 2,
                    tmdbId: null,
                    dateCreated: null,
                    mediaSources: [],
                },
            ],
            movies: [
                {
                    id: "movie",
                    type: "Movie",
                    seriesId: null,
                    seasonNumber: null,
                    episodeNumber: null,
                    tmdbId: 200,
                    dateCreated: null,
                    mediaSources: [],
                },
            ],
        });
        tmdbMockState.getTmdbShow.mockResolvedValue({ id: 999, name: "Wrong Show" });
        tmdbMockState.getTmdbSeason.mockResolvedValue({
            season_number: 1,
            episodes: [{ episode_number: 2 }],
        });
        tmdbMockState.getTmdbMovie.mockRejectedValue(new Error("TMDB unavailable"));
        const db = createMockDb([
            [{ jellyfinUrl: "http://jellyfin", jellyfinApiKey: "plain-test-key" }],
            [],
            [],
            [],
            [],
        ]);
        dbMockState.db = db;
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            expect(await syncCollectionFromJellyfin(USER_ID)).toEqual({
                added: 0,
                updated: 0,
                skipped: 2,
                configured: true,
            });
            expect(db.insert).not.toHaveBeenCalled();
        } finally {
            warn.mockRestore();
        }
    });

    it("does not re-create TMDB media or Collection rows on a subsequent sync", async () => {
        jellyfinMockState.fetchJellyfinCollectionInventory.mockResolvedValue({
            seriesTmdbByJellyfinId: new Map([["series-1", 100]]),
            episodes: [
                {
                    id: "episode-1",
                    type: "Episode",
                    seriesId: "series-1",
                    seasonNumber: 1,
                    episodeNumber: 2,
                    tmdbId: null,
                    dateCreated: null,
                    mediaSources: [],
                },
            ],
            movies: [
                {
                    id: "movie-1",
                    type: "Movie",
                    seriesId: null,
                    seasonNumber: null,
                    episodeNumber: null,
                    tmdbId: 200,
                    dateCreated: null,
                    mediaSources: [],
                },
            ],
        });
        const db = createMockDb([
            [{ jellyfinUrl: "http://jellyfin", jellyfinApiKey: "plain-test-key" }],
            [{ id: 11, tmdbId: 100 }],
            [{ id: 22, tmdbId: 200 }],
            [{ showId: 11, seasonNumber: 1, episodeNumber: 2 }],
            [{ id: 11, tmdbId: 100 }],
            [{ id: 22, tmdbId: 200 }],
            [{ id: 101, showId: 11, seasonNumber: 1, episodeNumber: 2 }],
            [
                {
                    id: 1,
                    mediaFormat: "digital",
                    resolution: "hd_1080p",
                    hdr: null,
                    audio: null,
                    audioChannels: null,
                    collectedAt: null,
                },
            ],
            [
                {
                    id: 2,
                    mediaFormat: "digital",
                    resolution: "hd_1080p",
                    hdr: null,
                    audio: null,
                    audioChannels: null,
                    collectedAt: null,
                },
            ],
            [
                {
                    id: 3,
                    mediaFormat: "digital",
                    resolution: "hd_1080p",
                    hdr: null,
                    audio: null,
                    audioChannels: null,
                    collectedAt: null,
                },
            ],
        ]);
        dbMockState.db = db;
        expect(await syncCollectionFromJellyfin(USER_ID)).toEqual({
            added: 0,
            updated: 0,
            skipped: 0,
            configured: true,
        });
        expect(db.insert).not.toHaveBeenCalled();
        expect(db.update).not.toHaveBeenCalled();
        expect(tmdbMockState.getTmdbShow).not.toHaveBeenCalled();
        expect(tmdbMockState.getTmdbMovie).not.toHaveBeenCalled();
        expect(tmdbMockState.getTmdbSeason).not.toHaveBeenCalled();
    });

    it("only fills null Collection fields and never overwrites existing values", async () => {
        jellyfinMockState.fetchJellyfinCollectionInventory.mockResolvedValue({
            seriesTmdbByJellyfinId: new Map(),
            episodes: [],
            movies: [
                {
                    id: "movie-1",
                    type: "Movie",
                    seriesId: null,
                    seasonNumber: null,
                    episodeNumber: null,
                    tmdbId: 200,
                    dateCreated: new Date("2026-01-02T00:00:00.000Z"),
                    mediaSources: [
                        {
                            container: "mkv",
                            mediaStreams: [
                                { type: "Video", height: 1080, videoRangeType: "HDR10" },
                                { type: "Audio", codec: "flac", channels: 2 },
                            ],
                        },
                    ],
                },
            ],
        });
        const existingCollectedAt = new Date("2024-01-01T00:00:00.000Z");
        const db = createMockDb([
            [{ jellyfinUrl: "http://jellyfin", jellyfinApiKey: "plain-test-key" }],
            [{ id: 22, tmdbId: 200 }],
            [{ id: 22, tmdbId: 200 }],
            [
                {
                    id: 500,
                    mediaFormat: "blu-ray",
                    resolution: "uhd_4k",
                    hdr: null,
                    audio: null,
                    audioChannels: "5.1",
                    collectedAt: existingCollectedAt,
                },
            ],
        ]);
        dbMockState.db = db;

        const result = await syncCollectionFromJellyfin(USER_ID);

        expect(result).toEqual({ added: 0, updated: 1, skipped: 0, configured: true });
        expect(db.__updatedValues[0]).toMatchObject({
            mediaFormat: "blu-ray",
            resolution: "uhd_4k",
            hdr: "hdr10",
            audio: "flac",
            audioChannels: "5.1",
            collectedAt: existingCollectedAt,
        });
    });
});

// ---------------------------------------------------------------------------
// syncWatchlist
// ---------------------------------------------------------------------------

describe("syncWatchlist", () => {
    it("matches a show by tmdb id, inserts it, and cleans up both watchlists", async () => {
        traktMockState.client = createMockTrakt({
            getWatchlistShows: vi.fn().mockResolvedValue([
                {
                    listed_at: "2026-01-01T00:00:00.000Z",
                    show: { title: "Show A", ids: { tmdb: 100 } },
                },
            ]),
        });
        const db = createMockDb([[{ id: 5 }]]);
        dbMockState.db = db;

        await syncWatchlist(USER_ID);

        expect(db.__insertedValues[0]).toMatchObject({ userId: USER_ID, showId: 5, movieId: null });
        expect(db.delete).toHaveBeenCalledTimes(2);
    });

    it("falls back to the trakt id when the tmdb id doesn't match locally", async () => {
        traktMockState.client = createMockTrakt({
            getWatchlistShows: vi.fn().mockResolvedValue([
                {
                    listed_at: "2026-01-01T00:00:00.000Z",
                    show: { title: "Show B", ids: { tmdb: 200, trakt: 300 } },
                },
            ]),
        });
        const db = createMockDb([[], [{ id: 6 }]]);
        dbMockState.db = db;

        await syncWatchlist(USER_ID);

        expect(db.__insertedValues[0]).toMatchObject({ showId: 6 });
    });

    it("counts an unresolved show and skips show cleanup but still cleans up movies", async () => {
        traktMockState.client = createMockTrakt({
            getWatchlistShows: vi
                .fn()
                .mockResolvedValue([
                    { listed_at: "2026-01-01T00:00:00.000Z", show: { title: "Unknown", ids: {} } },
                ]),
        });
        const db = createMockDb([]);
        dbMockState.db = db;

        await syncWatchlist(USER_ID);

        expect(db.insert).not.toHaveBeenCalled();
        expect(db.delete).toHaveBeenCalledTimes(1);
    });

    it("matches a movie by tmdb id and inserts it", async () => {
        traktMockState.client = createMockTrakt({
            getWatchlistMovies: vi.fn().mockResolvedValue([
                {
                    listed_at: "2026-01-01T00:00:00.000Z",
                    movie: { title: "Movie A", ids: { tmdb: 500 } },
                },
            ]),
        });
        const db = createMockDb([[{ id: 9 }]]);
        dbMockState.db = db;

        await syncWatchlist(USER_ID);

        expect(db.__insertedValues[0]).toMatchObject({ movieId: 9, showId: null });
    });

    it("catches an error from the Trakt fetch without throwing", async () => {
        traktMockState.client = createMockTrakt({
            getWatchlistShows: vi.fn().mockRejectedValue(new Error("trakt down")),
        });
        await expect(syncWatchlist(USER_ID)).resolves.toBeUndefined();
    });
});

// ---------------------------------------------------------------------------
// syncRatings
// ---------------------------------------------------------------------------

describe("syncRatings", () => {
    it("resolves show and movie ratings by trakt id and upserts both", async () => {
        traktMockState.client = createMockTrakt({
            getRatingsShows: vi.fn().mockResolvedValue([
                {
                    rating: 8,
                    rated_at: "2026-01-01T00:00:00.000Z",
                    show: { ids: { trakt: 111 } },
                },
            ]),
            getRatingsMovies: vi
                .fn()
                .mockResolvedValue([{ rating: 9, rated_at: null, movie: { ids: { trakt: 222 } } }]),
        });
        const db = createMockDb([[{ id: 1, traktId: 111 }], [{ id: 2, traktId: 222 }]]);
        dbMockState.db = db;

        await syncRatings(USER_ID);

        expect(db.__insertedValues).toEqual([
            expect.objectContaining({ mediaType: "show", showId: 1, rating: 8 }),
            expect.objectContaining({ mediaType: "movie", movieId: 2, rating: 9, ratedAt: null }),
        ]);
    });

    it("skips a rating whose trakt id can't be resolved locally", async () => {
        traktMockState.client = createMockTrakt({
            getRatingsShows: vi
                .fn()
                .mockResolvedValue([{ rating: 5, rated_at: null, show: { ids: { trakt: 999 } } }]),
        });
        const db = createMockDb([[]]);
        dbMockState.db = db;

        await syncRatings(USER_ID);

        expect(db.insert).not.toHaveBeenCalled();
    });

    it("skips the batch lookup entirely when there are no ratings of a given type", async () => {
        const db = createMockDb([]);
        dbMockState.db = db;

        await syncRatings(USER_ID);

        expect(db.select).not.toHaveBeenCalled();
        expect(db.insert).not.toHaveBeenCalled();
    });

    it("catches an error from the Trakt fetch without throwing", async () => {
        traktMockState.client = createMockTrakt({
            getRatingsShows: vi.fn().mockRejectedValue(new Error("trakt down")),
        });
        await expect(syncRatings(USER_ID)).resolves.toBeUndefined();
    });
});

// ---------------------------------------------------------------------------
// syncUserCollection
// ---------------------------------------------------------------------------

describe("syncUserCollection", () => {
    it("inserts a new show-level row plus a per-episode row, and counts synced once per show", async () => {
        traktMockState.client = createMockTrakt({
            getCollectionShows: vi.fn().mockResolvedValue([
                {
                    last_collected_at: "2026-01-01T00:00:00.000Z",
                    show: { ids: { tmdb: 100 } },
                    seasons: [
                        {
                            number: 1,
                            episodes: [
                                {
                                    number: 1,
                                    collected_at: "2026-01-02T00:00:00.000Z",
                                    metadata: { media_type: "bluray", resolution: "1080p" },
                                },
                            ],
                        },
                    ],
                },
            ]),
        });
        const db = createMockDb([[{ id: 5, tmdbId: 100 }], [], []]);
        dbMockState.db = db;

        const synced = await syncUserCollection(USER_ID);

        expect(synced).toBe(1);
        expect(db.__insertedValues[0]).toMatchObject({
            mediaType: "show",
            showId: 5,
            mediaFormat: "bluray",
            resolution: "1080p",
        });
        expect(db.__insertedValues[1]).toMatchObject({
            mediaType: "episode",
            showId: 5,
            season: 1,
            episode: 1,
        });
    });

    it("updates an existing show-level row instead of inserting", async () => {
        traktMockState.client = createMockTrakt({
            getCollectionShows: vi.fn().mockResolvedValue([{ show: { ids: { tmdb: 100 } } }]),
        });
        const db = createMockDb([[{ id: 5, tmdbId: 100 }], [{ id: 77 }]]);
        dbMockState.db = db;

        await syncUserCollection(USER_ID);

        expect(db.insert).not.toHaveBeenCalled();
        expect(db.update).toHaveBeenCalled();
    });

    it("skips a show whose tmdb id can't be resolved locally", async () => {
        traktMockState.client = createMockTrakt({
            getCollectionShows: vi.fn().mockResolvedValue([{ show: { ids: { tmdb: 999 } } }]),
        });
        const db = createMockDb([[]]);
        dbMockState.db = db;

        const synced = await syncUserCollection(USER_ID);

        expect(synced).toBe(0);
        expect(db.insert).not.toHaveBeenCalled();
    });

    it("inserts a new movie collection row", async () => {
        traktMockState.client = createMockTrakt({
            getCollectionMovies: vi.fn().mockResolvedValue([
                {
                    collected_at: "2026-01-01T00:00:00.000Z",
                    movie: { ids: { tmdb: 500 } },
                    metadata: { media_type: "web-dl" },
                },
            ]),
        });
        const db = createMockDb([[{ id: 9, tmdbId: 500 }], []]);
        dbMockState.db = db;

        const synced = await syncUserCollection(USER_ID);

        expect(synced).toBe(1);
        expect(db.__insertedValues[0]).toMatchObject({
            mediaType: "movie",
            movieId: 9,
            mediaFormat: "web-dl",
        });
    });

    it("updates an existing movie collection row instead of inserting", async () => {
        traktMockState.client = createMockTrakt({
            getCollectionMovies: vi.fn().mockResolvedValue([{ movie: { ids: { tmdb: 500 } } }]),
        });
        const db = createMockDb([[{ id: 9, tmdbId: 500 }], [{ id: 88 }]]);
        dbMockState.db = db;

        await syncUserCollection(USER_ID);

        expect(db.insert).not.toHaveBeenCalled();
        expect(db.update).toHaveBeenCalled();
    });

    it("returns 0 and doesn't throw when both Trakt calls fail", async () => {
        traktMockState.client = createMockTrakt({
            getCollectionShows: vi.fn().mockRejectedValue(new Error("trakt down")),
            getCollectionMovies: vi.fn().mockRejectedValue(new Error("trakt down")),
        });
        const synced = await syncUserCollection(USER_ID);
        expect(synced).toBe(0);
    });
});
