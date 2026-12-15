import type {
    JellyfinLibrary,
    JellyfinEpisode,
    JellyfinMovie,
    JellyfinLibrarySummary,
    JellyfinActivityEntry,
    JellyfinTopItem,
    JellyfinStatsTopContent,
    JellyfinHeatmapCell,
} from "@trakt-dashboard/types";

export interface JellyfinConfig {
    url: string;
    apiKey: string;
}

export function jellyfinFetch(cfg: JellyfinConfig, path: string, init?: RequestInit) {
    const base = cfg.url.replace(/\/$/, "");
    return fetch(`${base}${path}`, {
        ...init,
        headers: {
            Authorization: `MediaBrowser Client="TraktDashboard", Device="Server", DeviceId="trakt-dashboard", Version="1.0", Token="${cfg.apiKey}"`,
            "Content-Type": "application/json",
            ...(init?.headers ?? {}),
        },
    });
}

async function listJellyfinUsers(
    cfg: JellyfinConfig,
): Promise<Array<{ Id: string; Name: string }>> {
    const usersRes = await jellyfinFetch(cfg, "/Users");
    if (!usersRes.ok) throw new Error(`Jellyfin users fetch failed: ${usersRes.status}`);
    return (await usersRes.json()) as Array<{ Id: string; Name: string }>;
}

function pickJellyfinUser(users: Array<{ Id: string; Name: string }>): {
    Id: string;
    Name: string;
} {
    const jellyfinUser = process.env.JELLYFIN_USER;
    return jellyfinUser ? (users.find((u) => u.Name === jellyfinUser) ?? users[0]) : users[0];
}

export async function fetchJellyfinLibraries(cfg: JellyfinConfig): Promise<JellyfinLibrary[]> {
    // /Library/VirtualFolders can return empty for non-admin keys or certain Jellyfin builds.
    // Use /Users/{id}/Views instead — it returns the libraries visible to that user.
    const users = await listJellyfinUsers(cfg);
    if (!users.length) return [];

    const user = pickJellyfinUser(users);

    const viewsRes = await jellyfinFetch(cfg, `/Users/${user.Id}/Views`);
    if (!viewsRes.ok) throw new Error(`Jellyfin views fetch failed: ${viewsRes.status}`);
    const data = (await viewsRes.json()) as {
        Items: Array<{ Id: string; Name: string; CollectionType: string }>;
    };
    return (data.Items ?? []).map((lib) => ({
        id: lib.Id,
        name: lib.Name,
        collectionType: lib.CollectionType ?? "",
    }));
}

// Fetches every Series visible within `libraryIds` (or the whole server if omitted) and
// returns a tmdbId -> Jellyfin seriesId map. Callers that need to check/act on many shows in
// one run (e.g. the daily auto-delete job) should fetch this ONCE and reuse it, rather than
// re-fetching the full series list per candidate.
//
// Library scoping uses ParentId, NOT AncestorIds: AncestorIds is silently ignored by
// Jellyfin 10.11's /Items controller (verified live 2026-07-02 — a movie-library
// AncestorIds still returned every series on the server), which would void the scoping
// guarantee entirely. ParentId is honored but takes a single id, so scoped lookups fan
// out one request per configured library and merge.
export async function fetchJellyfinSeriesTmdbMap(
    cfg: JellyfinConfig,
    libraryIds?: string[],
): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    const scopes: Array<string | null> = libraryIds && libraryIds.length > 0 ? libraryIds : [null];
    for (const lib of scopes) {
        // AnyProviderIdEquals is broken in some Jellyfin builds (returns unfiltered results).
        // Fetch all Series with their ProviderIds and filter client-side instead.
        const params = new URLSearchParams({
            IncludeItemTypes: "Series",
            Recursive: "true",
            Fields: "ProviderIds",
            Limit: "2000",
        });
        if (lib) params.set("ParentId", lib);
        const res = await jellyfinFetch(cfg, `/Items?${params}`);
        if (!res.ok) continue;
        const data = (await res.json()) as {
            Items: Array<{ Id: string; ProviderIds?: Record<string, string> }>;
        };
        for (const item of data.Items ?? []) {
            const tmdbId = item.ProviderIds?.["Tmdb"];
            if (tmdbId && !map.has(tmdbId)) map.set(tmdbId, item.Id);
        }
    }
    return map;
}

async function findJellyfinSeriesId(
    cfg: JellyfinConfig,
    showTmdbId: number,
    libraryIds?: string[],
): Promise<string | null> {
    const map = await fetchJellyfinSeriesTmdbMap(cfg, libraryIds);
    return map.get(String(showTmdbId)) ?? null;
}

// Given an already-resolved Jellyfin seriesId, finds the item ID of one of its seasons.
// Exported so callers holding a seriesId from fetchJellyfinSeriesTmdbMap (e.g. the auto-delete
// job checking many seasons against one series) don't need to re-resolve the series each time.
export async function findJellyfinSeasonIdBySeriesId(
    cfg: JellyfinConfig,
    seriesId: string,
    seasonNumber: number,
): Promise<string | null> {
    // GET /Shows/{seriesId}/Seasons returns season items with their IndexNumber
    const res = await jellyfinFetch(cfg, `/Shows/${seriesId}/Seasons`);
    if (!res.ok) throw new Error(`Jellyfin seasons fetch failed: ${res.status}`);
    const data = (await res.json()) as {
        Items: Array<{ Id: string; IndexNumber?: number }>;
    };
    const seasonItem = (data.Items ?? []).find((s) => s.IndexNumber === seasonNumber);
    return seasonItem?.Id ?? null;
}

export async function findJellyfinSeasonEpisodes(
    cfg: JellyfinConfig,
    showTmdbId: number,
    seasonNumber: number,
): Promise<JellyfinEpisode[]> {
    const seriesId = await findJellyfinSeriesId(cfg, showTmdbId);
    if (!seriesId) return [];

    // /Items with AncestorIds/AnyProviderIdEquals are broken in some Jellyfin builds.
    // Use the dedicated /Shows/{id}/Episodes endpoint which filters correctly.
    const params = new URLSearchParams({
        Season: String(seasonNumber),
        Fields: "Path",
    });
    const res = await jellyfinFetch(cfg, `/Shows/${seriesId}/Episodes?${params}`);
    if (!res.ok) throw new Error(`Jellyfin season episodes fetch failed: ${res.status}`);
    const data = (await res.json()) as {
        Items: Array<{ Id: string; Name: string; SeriesName?: string; Path?: string }>;
    };
    return (data.Items ?? []).map((item) => ({
        id: item.Id,
        name: item.Name ?? "",
        seriesName: item.SeriesName ?? "",
        path: item.Path ?? null,
    }));
}

export async function findJellyfinEpisode(
    cfg: JellyfinConfig,
    showTmdbId: number,
    seasonNumber: number,
    episodeNumber: number,
    libraryIds?: string[],
): Promise<JellyfinEpisode | null> {
    // The old implementation filtered server-side via AnyProviderIdEquals + AncestorIds.
    // Both are unreliable on current Jellyfin builds (unfiltered results / silently
    // ignored), which for a delete-adjacent lookup means potentially returning a random
    // same-numbered episode of a DIFFERENT show. Resolve the series by TMDB id
    // client-side, then use /Shows/{id}/Episodes which filters correctly.
    const seriesId = await findJellyfinSeriesId(cfg, showTmdbId, libraryIds);
    if (!seriesId) return null;

    const params = new URLSearchParams({
        Season: String(seasonNumber),
        Fields: "Path",
    });
    const res = await jellyfinFetch(cfg, `/Shows/${seriesId}/Episodes?${params}`);
    if (!res.ok) throw new Error(`Jellyfin episode lookup failed: ${res.status}`);
    const data = (await res.json()) as {
        Items: Array<{
            Id: string;
            Name: string;
            SeriesName?: string;
            Path?: string;
            IndexNumber?: number;
        }>;
    };
    const item = (data.Items ?? []).find((e) => e.IndexNumber === episodeNumber) ?? null;
    if (!item) return null;
    return {
        id: item.Id,
        name: item.Name ?? "",
        seriesName: item.SeriesName ?? "",
        path: item.Path ?? null,
    };
}

// Movie counterpart to fetchJellyfinSeriesTmdbMap (N5-T04) — fetches every Movie visible
// within `libraryIds` (or the whole server if omitted) and returns a tmdbId -> Jellyfin
// itemId map. Same ParentId-per-library scoping rationale: AncestorIds is silently ignored
// by Jellyfin 10.11's /Items controller. Callers acting on many movies in one run (the
// daily auto-delete job) should fetch this ONCE and reuse it.
export async function fetchJellyfinMoviesTmdbMap(
    cfg: JellyfinConfig,
    libraryIds?: string[],
): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    const scopes: Array<string | null> = libraryIds && libraryIds.length > 0 ? libraryIds : [null];
    for (const lib of scopes) {
        const params = new URLSearchParams({
            IncludeItemTypes: "Movie",
            Recursive: "true",
            Fields: "ProviderIds",
            Limit: "2000",
        });
        if (lib) params.set("ParentId", lib);
        const res = await jellyfinFetch(cfg, `/Items?${params}`);
        if (!res.ok) continue;
        const data = (await res.json()) as {
            Items: Array<{ Id: string; ProviderIds?: Record<string, string> }>;
        };
        for (const item of data.Items ?? []) {
            const tmdbId = item.ProviderIds?.["Tmdb"];
            if (tmdbId && !map.has(tmdbId)) map.set(tmdbId, item.Id);
        }
    }
    return map;
}

export async function findJellyfinMovie(
    cfg: JellyfinConfig,
    movieTmdbId: number,
): Promise<JellyfinMovie | null> {
    // Same rationale as the series lookup: AnyProviderIdEquals returns unfiltered results
    // on some builds, and the movie id from this lookup feeds the manual delete button —
    // trusting it server-side risks deleting a random unrelated movie. Fetch with
    // ProviderIds and match the TMDB id client-side.
    const params = new URLSearchParams({
        IncludeItemTypes: "Movie",
        Recursive: "true",
        Fields: "Path,ProviderIds",
        Limit: "2000",
    });
    const res = await jellyfinFetch(cfg, `/Items?${params}`);
    if (!res.ok) throw new Error(`Jellyfin movie lookup failed: ${res.status}`);
    const data = (await res.json()) as {
        Items: Array<{
            Id: string;
            Name: string;
            Path?: string;
            ProviderIds?: Record<string, string>;
        }>;
    };
    const target = String(movieTmdbId);
    const item = (data.Items ?? []).find((m) => m.ProviderIds?.["Tmdb"] === target) ?? null;
    if (!item) return null;
    return { id: item.Id, name: item.Name ?? "", path: item.Path ?? null };
}

export async function deleteJellyfinItem(cfg: JellyfinConfig, itemId: string): Promise<void> {
    const res = await jellyfinFetch(cfg, `/Items/${itemId}?deleteFiles=true`, {
        method: "DELETE",
    });
    if (!res.ok) throw new Error(`Jellyfin delete failed: ${res.status}`);
}

export interface JellyfinCollectionItem {
    id: string;
    type: "Episode" | "Movie";
    seriesId: string | null;
    seasonNumber: number | null;
    episodeNumber: number | null;
    tmdbId: number | null;
    dateCreated: Date | null;
    mediaSources: Array<{
        container?: string;
        mediaStreams?: Array<{
            type?: string;
            codec?: string;
            width?: number;
            height?: number;
            videoRange?: string;
            videoRangeType?: string;
            channels?: number;
            channelLayout?: string;
        }>;
    }>;
}

export interface JellyfinCollectionInventory {
    seriesTmdbByJellyfinId: Map<string, number>;
    episodes: JellyfinCollectionItem[];
    movies: JellyfinCollectionItem[];
}

interface RawJellyfinCollectionItem {
    Id: string;
    Type: "Episode" | "Movie" | "Series";
    SeriesId?: string;
    ParentIndexNumber?: number;
    IndexNumber?: number;
    ProviderIds?: Record<string, string>;
    DateCreated?: string;
    MediaSources?: Array<{
        Container?: string;
        MediaStreams?: Array<{
            Type?: string;
            Codec?: string;
            Width?: number;
            Height?: number;
            VideoRange?: string;
            VideoRangeType?: string;
            Channels?: number;
            ChannelLayout?: string;
        }>;
    }>;
}

function parseJellyfinCollectionItem(item: RawJellyfinCollectionItem): JellyfinCollectionItem {
    const tmdbId = Number(item.ProviderIds?.Tmdb);
    const dateCreated = item.DateCreated ? new Date(item.DateCreated) : null;
    return {
        id: item.Id,
        type: item.Type as "Episode" | "Movie",
        seriesId: item.SeriesId ?? null,
        seasonNumber: item.ParentIndexNumber ?? null,
        episodeNumber: item.IndexNumber ?? null,
        tmdbId: Number.isSafeInteger(tmdbId) && tmdbId > 0 ? tmdbId : null,
        dateCreated: dateCreated && !Number.isNaN(dateCreated.getTime()) ? dateCreated : null,
        mediaSources: (item.MediaSources ?? []).map((source) => ({
            container: source.Container,
            mediaStreams: source.MediaStreams?.map((stream) => ({
                type: stream.Type,
                codec: stream.Codec,
                width: stream.Width,
                height: stream.Height,
                videoRange: stream.VideoRange,
                videoRangeType: stream.VideoRangeType,
                channels: stream.Channels,
                channelLayout: stream.ChannelLayout,
            })),
        })),
    };
}

async function fetchJellyfinCollectionPage(
    cfg: JellyfinConfig,
    type: "Series" | "Episode" | "Movie",
    startIndex: number,
    userId: string,
): Promise<{ items: RawJellyfinCollectionItem[]; total: number }> {
    const params = new URLSearchParams({
        IncludeItemTypes: type,
        Recursive: "true",
        Fields: "ProviderIds,MediaSources,DateCreated",
        StartIndex: String(startIndex),
        Limit: "500",
        UserId: userId,
    });
    const res = await jellyfinFetch(cfg, `/Items?${params}`);
    if (!res.ok) throw new Error(`Jellyfin collection ${type} fetch failed: ${res.status}`);
    const data = (await res.json()) as {
        Items?: RawJellyfinCollectionItem[];
        TotalRecordCount?: number;
    };
    return { items: data.Items ?? [], total: data.TotalRecordCount ?? 0 };
}

async function fetchAllJellyfinCollectionItems(
    cfg: JellyfinConfig,
    type: "Series" | "Episode" | "Movie",
    userId: string,
): Promise<RawJellyfinCollectionItem[]> {
    const items: RawJellyfinCollectionItem[] = [];
    for (let startIndex = 0; ; ) {
        const page = await fetchJellyfinCollectionPage(cfg, type, startIndex, userId);
        items.push(...page.items);
        if (items.length >= page.total) return items;
        if (page.items.length === 0) {
            throw new Error(
                `Jellyfin collection ${type} pagination stopped before all items were returned`,
            );
        }
        startIndex += page.items.length;
    }
}

export async function fetchJellyfinCollectionInventory(
    cfg: JellyfinConfig,
): Promise<JellyfinCollectionInventory> {
    // Query through a real user's view (the one the web UI shows): items living under a
    // folder that is orphaned from the library tree (e.g. a merged-in location Jellyfin
    // never re-parented) are invisible to the server-wide /Items view but present in the
    // user view, so the user-scoped query is the source of truth for "what the user has".
    const users = await listJellyfinUsers(cfg);
    if (!users.length) throw new Error("Jellyfin returned no users");
    const userId = pickJellyfinUser(users).Id;
    const [series, episodes, movies] = await Promise.all([
        fetchAllJellyfinCollectionItems(cfg, "Series", userId),
        fetchAllJellyfinCollectionItems(cfg, "Episode", userId),
        fetchAllJellyfinCollectionItems(cfg, "Movie", userId),
    ]);
    const seriesTmdbByJellyfinId = new Map<string, number>();
    for (const item of series) {
        const tmdbId = Number(item.ProviderIds?.Tmdb);
        if (Number.isSafeInteger(tmdbId) && tmdbId > 0) {
            seriesTmdbByJellyfinId.set(item.Id, tmdbId);
        }
    }
    return {
        seriesTmdbByJellyfinId,
        // Jellyfin's /Items?IncludeItemTypes=Movie also returns BoxSet collection containers
        // (paths like .../collections/xxx [boxset]) whose provider id is a TMDB collection id,
        // not a movie id — those would always fail the TMDB lookup and count as skipped.
        episodes: episodes
            .filter((item) => item.Type === "Episode")
            .map(parseJellyfinCollectionItem),
        movies: movies.filter((item) => item.Type === "Movie").map(parseJellyfinCollectionItem),
    };
}

// ─── Active Sessions (now-playing) ───────────────────────────────────────────

interface RawNowPlayingItem {
    Id: string;
    Name: string;
    Type: "Episode" | "Movie" | string;
    SeriesName?: string;
    SeriesId?: string;
    ParentIndexNumber?: number; // season
    IndexNumber?: number; // episode
    RunTimeTicks?: number;
    ProviderIds?: { Tmdb?: string; Imdb?: string };
    ImageTags?: { Primary?: string };
    SeriesPrimaryImageTag?: string;
}

interface RawSession {
    NowPlayingItem?: RawNowPlayingItem;
    PlayState?: { PositionTicks?: number; IsPaused?: boolean };
    UserId?: string;
    UserName?: string;
}

export interface JellyfinActiveSession {
    jellyfinItemId: string;
    mediaType: "episode" | "movie";
    title: string;
    seriesTitle: string | null;
    seriesJellyfinId: string | null;
    seasonNumber: number | null;
    episodeNumber: number | null;
    runtimeMinutes: number | null;
    progressPct: number; // 0-100
    isPaused: boolean;
    tmdbShowId: number | null; // series TMDB ID (for episodes)
    tmdbMovieId: number | null; // movie TMDB ID
}

export async function getActiveSessions(
    cfg: JellyfinConfig,
    username?: string,
): Promise<JellyfinActiveSession | null> {
    const res = await jellyfinFetch(cfg, "/Sessions?ActiveWithinSeconds=60");
    if (!res.ok) throw new Error(`Jellyfin sessions failed: ${res.status}`);
    const sessions = (await res.json()) as RawSession[];

    // On a shared Jellyfin server /Sessions returns every account's playback. When a
    // username is configured, only consider that user's sessions so we never report
    // (or "catch up" Trakt against) someone else's now-playing.
    const wanted = username?.trim().toLowerCase();

    for (const session of sessions) {
        const item = session.NowPlayingItem;
        if (!item) continue;
        if (wanted && (session.UserName ?? "").toLowerCase() !== wanted) continue;

        const mediaType =
            item.Type === "Movie" ? "movie" : item.Type === "Episode" ? "episode" : null;
        if (!mediaType) continue;

        const runtimeTicks = item.RunTimeTicks ?? null;
        const positionTicks = session.PlayState?.PositionTicks ?? 0;
        const runtimeMinutes = runtimeTicks ? Math.round(runtimeTicks / 600_000_000) : null;
        const progressPct =
            runtimeTicks && runtimeTicks > 0
                ? Math.min(100, Math.max(0, (positionTicks / runtimeTicks) * 100))
                : 0;

        const tmdbStr = item.ProviderIds?.Tmdb;
        const tmdbId = tmdbStr ? parseInt(tmdbStr, 10) : null;

        return {
            jellyfinItemId: item.Id,
            mediaType,
            title: item.Name,
            seriesTitle: item.SeriesName ?? null,
            seriesJellyfinId: item.SeriesId ?? null,
            seasonNumber: item.ParentIndexNumber ?? null,
            episodeNumber: item.IndexNumber ?? null,
            runtimeMinutes,
            progressPct,
            isPaused: session.PlayState?.IsPaused ?? false,
            tmdbShowId: mediaType === "episode" ? tmdbId : null,
            tmdbMovieId: mediaType === "movie" ? tmdbId : null,
        };
    }
    return null;
}

export async function autoDeleteJellyfinEpisode(
    cfg: JellyfinConfig,
    autoDeleteLibraryIds: string[],
    showTmdbId: number,
    seasonNumber: number,
    episodeNumber: number,
): Promise<void> {
    if (autoDeleteLibraryIds.length === 0) return;

    // Restrict search to the configured auto-delete libraries (ParentId per library,
    // see fetchJellyfinSeriesTmdbMap) so we never touch media the user didn't opt into.
    const episode = await findJellyfinEpisode(
        cfg,
        showTmdbId,
        seasonNumber,
        episodeNumber,
        autoDeleteLibraryIds,
    );
    if (!episode) return;

    await deleteJellyfinItem(cfg, episode.id);
}

// ─── Jellyfin Statistics ──────────────────────────────────────────────────────

async function getJellyfinFirstUserId(cfg: JellyfinConfig): Promise<string | null> {
    const res = await jellyfinFetch(cfg, "/Users");
    if (!res.ok) return null;
    const users = (await res.json()) as Array<{ Id: string; Name: string }>;
    if (!users.length) return null;
    const wanted = process.env.JELLYFIN_USER?.trim().toLowerCase();
    const user = wanted
        ? (users.find((u) => u.Name.toLowerCase() === wanted) ?? users[0])
        : users[0];
    return user.Id;
}

export async function getJellyfinLibrarySummary(
    cfg: JellyfinConfig,
): Promise<JellyfinLibrarySummary> {
    const makeUrl = (type: string) => `/Items?IncludeItemTypes=${type}&Recursive=true&Limit=0`;
    const [moviesRes, seriesRes, episodesRes] = await Promise.all([
        jellyfinFetch(cfg, makeUrl("Movie")),
        jellyfinFetch(cfg, makeUrl("Series")),
        jellyfinFetch(cfg, makeUrl("Episode")),
    ]);
    const getCount = async (res: Response) => {
        if (!res.ok) return 0;
        const d = (await res.json()) as { TotalRecordCount?: number };
        return d.TotalRecordCount ?? 0;
    };
    const [movieCount, seriesCount, episodeCount] = await Promise.all([
        getCount(moviesRes),
        getCount(seriesRes),
        getCount(episodesRes),
    ]);
    return { movieCount, seriesCount, episodeCount };
}

export async function getJellyfinActivityLog(
    cfg: JellyfinConfig,
    limit = 50,
): Promise<JellyfinActivityEntry[]> {
    const params = new URLSearchParams({ limit: String(limit), hasUserId: "true" });
    const res = await jellyfinFetch(cfg, `/System/ActivityLog/Entries?${params}`);
    if (!res.ok) return [];
    const data = (await res.json()) as {
        Items: Array<{
            Date: string;
            Name: string;
            Type: string;
            UserName?: string;
            ItemId?: string;
        }>;
    };
    return (data.Items ?? [])
        .filter((e) => e.Type === "VideoPlaybackStopped" || e.Type === "VideoPlayback")
        .map((e) => ({
            date: e.Date,
            name: e.Name,
            type: e.Type,
            userName: e.UserName ?? null,
            itemId: e.ItemId ?? null,
        }));
}

export async function getJellyfinTopItems(cfg: JellyfinConfig): Promise<JellyfinStatsTopContent> {
    const userId = await getJellyfinFirstUserId(cfg);
    if (!userId) return { movies: [], series: [] };

    const makeParams = (type: string) =>
        new URLSearchParams({
            SortBy: "PlayCount",
            SortOrder: "Descending",
            IncludeItemTypes: type,
            Recursive: "true",
            Fields: "UserData",
            Filters: "IsPlayed",
            Limit: "10",
        });

    const [moviesRes, seriesRes] = await Promise.all([
        jellyfinFetch(cfg, `/Users/${userId}/Items?${makeParams("Movie")}`),
        jellyfinFetch(cfg, `/Users/${userId}/Items?${makeParams("Series")}`),
    ]);

    const parseItems = async (
        res: Response,
        type: JellyfinTopItem["type"],
    ): Promise<JellyfinTopItem[]> => {
        if (!res.ok) return [];
        const d = (await res.json()) as {
            Items: Array<{ Id: string; Name: string; UserData?: { PlayCount?: number } }>;
        };
        return (d.Items ?? [])
            .filter((item) => (item.UserData?.PlayCount ?? 0) > 0)
            .map((item) => ({
                id: item.Id,
                name: item.Name,
                playCount: item.UserData?.PlayCount ?? 0,
                type,
            }));
    };

    const [movies, series] = await Promise.all([
        parseItems(moviesRes, "Movie"),
        parseItems(seriesRes, "Series"),
    ]);
    return { movies, series };
}

export async function getJellyfinPlayHeatmap(cfg: JellyfinConfig): Promise<JellyfinHeatmapCell[]> {
    const params = new URLSearchParams({ limit: "1000", hasUserId: "true" });
    const res = await jellyfinFetch(cfg, `/System/ActivityLog/Entries?${params}`);
    if (!res.ok) return [];
    const data = (await res.json()) as {
        Items: Array<{ Date: string; Type: string }>;
    };

    const counts = new Map<string, number>();
    for (const item of data.Items ?? []) {
        if (item.Type !== "VideoPlaybackStopped" && item.Type !== "VideoPlayback") continue;
        const d = new Date(item.Date);
        const key = `${d.getUTCDay()}_${d.getUTCHours()}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }

    return Array.from(counts.entries()).map(([key, count]) => {
        const [day, hour] = key.split("_").map(Number);
        return { dayOfWeek: day, hour, count };
    });
}
