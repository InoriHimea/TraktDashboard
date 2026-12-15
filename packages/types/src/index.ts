// ─── Show ────────────────────────────────────────────────────────────────────

export type ShowStatus =
    | "returning series"
    | "ended"
    | "canceled"
    | "in production"
    | "planned"
    | "pilot"
    | "unknown";

export interface Show {
    id: number;
    tmdbId: number;
    tvdbId: number | null;
    imdbId: string | null;
    traktId: number | null;
    traktSlug: string | null;
    title: string;
    overview: string | null;
    status: ShowStatus;
    firstAired: string | null;
    network: string | null;
    genres: string[];
    posterPath: string | null;
    backdropPath: string | null;
    totalEpisodes: number;
    totalSeasons: number;
    lastSyncedAt: string;
    createdAt: string;
    // Multilingual fields
    originalName: string | null;
    originalLanguage: string | null; // TMDB original_language, e.g. "ja", "en", "ko"
    translatedName: string | null;
    translatedOverview: string | null;
    displayLanguage: string | null;
}

// ─── Season ──────────────────────────────────────────────────────────────────

export interface Season {
    id: number;
    showId: number;
    seasonNumber: number;
    episodeCount: number;
    airDate: string | null;
    overview: string | null;
    posterPath: string | null;
}

// ─── Episode ─────────────────────────────────────────────────────────────────

export interface Episode {
    id: number;
    showId: number;
    seasonId: number | null;
    seasonNumber: number;
    episodeNumber: number;
    title: string | null;
    overview: string | null;
    runtime: number | null;
    airDate: string | null;
    stillPath: string | null;
    traktId: number | null;
    tmdbId: number | null;
}

// ─── Watch History ────────────────────────────────────────────────────────────

export interface WatchHistory {
    id: number;
    userId: number;
    episodeId: number;
    watchedAt: string;
    traktPlayId: string | null;
    source: string; // 'manual' | 'trakt' etc.
}

// ─── Progress ────────────────────────────────────────────────────────────────

export interface EpisodeProgress {
    episodeId: number;
    seasonNumber: number;
    episodeNumber: number;
    title: string | null;
    translatedTitle: string | null;
    overview: string | null;
    translatedOverview: string | null;
    airDate: string | null;
    watched: boolean;
    watchedAt: string | null;
    aired: boolean;
    stillPath: string | null;
    runtime: number | null;
}

export interface CalendarEpisode {
    id: number;
    seasonNumber: number;
    episodeNumber: number;
    title: string | null;
    overview: string | null;
    runtime: number | null;
    stillPath: string | null;
    airDate: string | null;
    /** Whether the current user has any watch-history entry for this episode (P1-T13). */
    watched: boolean;
    /** True when this episode is the last episode of its season (season finale). */
    isFinale: boolean;
    show: {
        id: number;
        title: string;
        originalName: string | null;
        translatedName: string | null;
        posterPath: string | null;
        backdropPath: string | null;
        network: string | null;
        status: string;
    };
}

export interface SeasonProgress {
    seasonNumber: number;
    episodeCount: number;
    watchedCount: number;
    airedCount: number;
    posterPath: string | null;
    episodes: EpisodeProgress[];
}

export interface ShowProgress {
    show: Show;
    airedEpisodes: number;
    watchedEpisodes: number;
    nextEpisode: Episode | null;
    lastWatchedAt: string | null;
    completed: boolean;
    percentage: number;
    seasons: SeasonProgress[];
}

// ─── Up Next ─────────────────────────────────────────────────────────────────

export interface UpNextItem {
    showId: number;
    showTitle: string;
    posterPath: string | null;
    lastWatchedAt: string | null;
    nextEpisode: {
        id: number;
        seasonNumber: number;
        episodeNumber: number;
        title: string | null;
        stillPath: string | null;
        airDate: string | null;
        runtime: number | null;
    };
}

// ─── Ratings ─────────────────────────────────────────────────────────────────

export interface UserRating {
    id: number;
    mediaType: "show" | "movie";
    showId: number | null;
    movieId: number | null;
    rating: number; // 1-10
    ratedAt: string | null;
}

export interface UserList {
    id: number;
    traktId: number | null;
    traktSlug: string | null;
    name: string;
    description: string | null;
    privacy: "private" | "friends" | "public";
    sortBy: string;
    sortHow: string;
    itemCount: number;
    updatedAt: string;
    createdAt: string;
}

export interface UserListItem {
    id: number;
    listId: number;
    mediaType: "show" | "movie";
    showId: number | null;
    movieId: number | null;
    rank: number | null;
    notes: string | null;
    listedAt: string | null;
    // Joined metadata
    title?: string;
    year?: number | null;
    posterPath?: string | null;
}

export interface UserNote {
    id: number;
    mediaType: "episode" | "show" | "movie";
    showId: number | null;
    movieId: number | null;
    season: number | null;
    episode: number | null;
    content: string;
    updatedAt: string;
    createdAt: string;
}

// ─── Sync ─────────────────────────────────────────────────────────────────────

export type SyncStatus = "idle" | "running" | "completed" | "error";

export interface FailedShowSyncItem {
    tmdbId: number;
    title: string;
    error: string;
    retryCount?: number;
    alert?: boolean;
    lastTriedAt?: string;
}

export interface SyncState {
    status: SyncStatus;
    lastSyncAt: string | null;
    currentShow: string | null;
    currentIndex?: number | null;
    progress: number;
    total: number;
    error: string | null;
    failedShows: FailedShowSyncItem[];
    successCount?: number;
    failedCount?: number;
    alerts?: FailedShowSyncItem[];
    alertCount?: number;
}

export interface SyncDebugState {
    syncStatus: SyncStatus;
    currentShow: string | null;
    progress: number;
    total: number;
    failedCount: number;
    dbCounts: {
        shows: number;
        watchHistory: number;
        userShowProgress: number;
    };
    updatedAt: string | null;
}

// ─── API Responses ────────────────────────────────────────────────────────────

/**
 * Generic API envelope returned by all backend routes.
 *
 * NOTE: This is intentionally NOT a discriminated union to avoid widespread
 * breaking changes across all callers. Treat as: data is present on success,
 * error is present on failure. A future refactor should convert this to:
 *   | { success: true; data: T; error?: never }
 *   | { success: false; error: string; data?: never }
 */
export interface ApiResponse<T> {
    ok?: true;
    data: T;
    error?: string;
}

export interface PaginatedResponse<T> {
    ok?: true;
    data: T[];
    total: number;
    limit: number;
    offset: number;
}

/** Error envelope returned by the `apiError` helper (P1-T10). */
export interface ApiErrorResponse {
    ok: false;
    error: string;
    details?: unknown;
}

/**
 * Canonical discriminated union (P1-T10). Use for callers that handle both
 * outcomes explicitly; `ApiResponse<T>` remains the success-unwrap shape used by
 * the typed web client.
 */
export type ApiResult<T> = { ok: true; data: T } | ApiErrorResponse;

// ─── Stats ────────────────────────────────────────────────────────────────────

export interface StatsOverview {
    totalEpisodesWatched: number;
    totalShowsWatched: number;
    totalShowsCompleted: number;
    totalMoviesWatched: number;
    totalMovieWatches: number;
    totalRuntimeMinutes: number;
    totalEpisodeRuntimeMinutes: number;
    totalMovieRuntimeMinutes: number;
    monthlyActivity: Array<{ month: string; count: number }>;
    topGenres: Array<{ name: string; count: number }>;
    recentlyWatched: Array<{
        showId: number;
        showTitle: string;
        posterPath: string | null;
        stillPath: string | null;
        episodeTitle: string | null;
        seasonNumber: number;
        episodeNumber: number;
        watchedAt: string;
    }>;
    recentlyWatchedMovies: Array<{
        movieId: number;
        movieTitle: string;
        posterPath: string | null;
        watchedAt: string;
    }>;
    yearComparison: { thisYear: number; lastYear: number };
    longestStreakDays: number;
    avgDailyWatches30d: number;
    heatmap: Array<{ date: string; count: number }>;
    weekdayDistribution: Array<{ weekday: number; count: number }>;
    ratingDistribution: Array<{ rating: number; count: number }>;
}

// ─── Discover ────────────────────────────────────────────────────────────────

export interface DiscoverItem {
    type: "show" | "movie";
    traktId: number;
    traktSlug: string;
    title: string;
    year: number | null;
    tmdbId: number | null;
    imdbId: string | null;
    watchers?: number;
    localId: number | null;
    posterPath: string | null;
    inWatchlist: boolean;
}

// ─── Search ──────────────────────────────────────────────────────────────────

export interface SearchResult {
    type: "show" | "movie";
    traktId: number;
    slug: string;
    title: string;
    // Local library rows may not carry a usable year (e.g. missing air date)
    year: number | null;
    tmdbId: number | null;
    posterPath: string | null;
    localId: number | null;
    inWatchlist: boolean;
}

// ─── Now Playing ─────────────────────────────────────────────────────────────

export interface JellyfinNowPlaying {
    jellyfinItemId: string;
    mediaType: "episode" | "movie";
    title: string;
    seriesTitle: string | null;
    seasonNumber: number | null;
    episodeNumber: number | null;
    posterUrl: string | null; // absolute Jellyfin image URL
    runtimeMinutes: number | null;
    progressPct: number; // 0-100
    isPaused: boolean;
    localShowId: number | null;
    localMovieId: number | null;
}

export interface NowPlayingEpisode {
    show: {
        title: string;
        posterPath: string | null;
        traktSlug: string | null;
    };
    episode: {
        seasonNumber: number;
        episodeNumber: number;
        title: string | null; // nullable: Trakt may not return a title for unaired episodes
    };
    expiresAt: string; // ISO 8601
    runtime: number | null; // minutes
}

// ─── Trakt Official Stats ─────────────────────────────────────────────────────

export interface TraktOfficialStats {
    movies: { plays: number; watched: number; minutes: number; collected: number; ratings: number };
    shows: { watched: number; collected: number; ratings: number };
    episodes: {
        plays: number;
        watched: number;
        minutes: number;
        collected: number;
        ratings: number;
    };
    ratings: { total: number; distribution: Record<string, number> };
}

// ─── Auth ─────────────────────────────────────────────────────────────────────

export type * from "./rss.js";

export interface User {
    id: number;
    localUsername: string | null;
    localPasswordHash: string | null;
    traktUsername: string | null;
    traktAccessToken: string | null;
    traktRefreshToken: string | null;
    tokenExpiresAt: string | null;
    createdAt: string;
}

export interface AuthStatus {
    authenticated: boolean;
    user: Pick<User, "id" | "localUsername" | "traktUsername"> | null;
}

// ─── User Settings ────────────────────────────────────────────────────────────

export interface UserSettings {
    userId: number;
    displayLanguage: string;
    syncIntervalMinutes: number;
    httpProxy: string | null;
    jellyfinUrl: string | null;
    jellyfinApiKey: string | null;
    jellyfinAutoDeleteLibraryIds: string[] | null;
    jellyfinAutoDeleteUserId?: string | null;
    jellyfinAutoDeleteBindingAvailable?: boolean;
    jellyfinAutoDeleteBindingRevision?: string | null;
    jellyfinAutoDeleteEnabled: boolean;
    notificationEventTypes: string[];
}

// ─── Jellyfin ─────────────────────────────────────────────────────────────────

export interface JellyfinDeleteUser {
    id: string;
    name: string;
    disabled: boolean;
}

export interface JellyfinLibrary {
    id: string;
    name: string;
    collectionType: string;
}

export interface JellyfinEpisode {
    id: string;
    name: string;
    seriesName: string;
    path: string | null;
}

export interface JellyfinMovie {
    id: string;
    name: string;
    path: string | null;
}

export interface JellyfinLibrarySummary {
    movieCount: number;
    seriesCount: number;
    episodeCount: number;
}

export interface JellyfinActivityEntry {
    date: string;
    name: string;
    type: string;
    userName: string | null;
    itemId: string | null;
}

export interface JellyfinTopItem {
    id: string;
    name: string;
    playCount: number;
    type: "Movie" | "Series";
}

export interface JellyfinStatsTopContent {
    movies: JellyfinTopItem[];
    series: JellyfinTopItem[];
}

export interface JellyfinHeatmapCell {
    dayOfWeek: number;
    hour: number;
    count: number;
}

export interface JellyfinDeleteQueueEntry {
    id: number;
    seasonNumber: number | null; // null = 整剧（仅 show 场景有意义）
    queuedAt: string;
    show: { id: number; title: string; posterPath: string | null } | null;
    movie: { id: number; title: string; posterPath: string | null } | null;
}

export interface JellyfinDeleteHistoryEntry {
    id: number;
    showId: number | null;
    movieId: number | null;
    seasonNumber: number | null;
    title: string;
    status: "deleted" | "not_found" | "failed";
    errorMessage: string | null;
    processedAt: string;
}

export interface JellyfinDeleteExclusion {
    id: number;
    showId: number | null;
    movieId: number | null;
    seasonNumber: number | null; // null = 整剧排除
    mode: "never" | "defer";
    deferUntil: string | null;
    createdAt: string;
    title: string;
}

// ─── Episode Detail ───────────────────────────────────────────────────────────

export interface EpisodeDetailData {
    episodeId: number;
    showId: number;
    seasonNumber: number;
    episodeNumber: number;
    title: string | null;
    translatedTitle: string | null;
    overview: string | null;
    translatedOverview: string | null;
    airDate: string | null;
    runtime: number | null;
    stillPath: string | null;
    watched: boolean;
    watchedAt: string | null;
    traktRating: number | null; // 0–100 integer
    directors: string[];
    show: {
        id: number;
        title: string;
        translatedName: string | null;
        posterPath: string | null;
        backdropPath: string | null;
        genres: string[];
        traktId: number | null;
        traktSlug: string | null;
        tmdbId: number;
        imdbId: string | null;
        tvdbId: number | null;
    };
    seasonEpisodes: EpisodeProgress[];
}

export interface WatchHistoryEntry {
    id: number;
    episodeId: number;
    seasonNumber: number;
    episodeNumber: number;
    episodeTitle: string | null;
    watchedAt: string | null; // ISO 8601 or null (Unknown date)
    source: "trakt" | "manual";
}

// ─── Watch History Duplicate Audit ─────────────────────────────────────────────

export interface HistoryDuplicateEntry {
    id: number; // local watch_history.id
    watchedAt: string; // ISO 8601
    gapFromPreviousHours: number | null; // null for the earliest entry in the group
    suggested: boolean; // pre-checked as a likely-bug duplicate (part of a burst, not its earliest entry)
}

export interface HistoryDuplicateGroup {
    mediaType: "episode" | "movie";
    showId: number | null;
    showTitle: string | null;
    showTranslatedName: string | null;
    seasonNumber: number | null;
    episodeNumber: number | null;
    episodeTitle: string | null;
    episodeTranslatedTitle: string | null;
    movieId: number | null;
    movieTitle: string | null;
    runtime: number | null; // minutes; powers each entry's watch-interval end time (watchedAt + runtime)
    entries: HistoryDuplicateEntry[];
}

export interface RemoveHistoryDuplicatesResult {
    ok: boolean;
    deleted: number;
    notFound: number;
}

// ─── Watch History Restore ─────────────────────────────────────────────────────

export interface RestorableHistoryEntry {
    id: number; // local watch_history.id
    mediaType: "episode" | "movie";
    // 'trakt' — was synced from Trakt, no longer found there (the primary case).
    // 'manual' — marked watched in-app, never pushed to Trakt at all.
    source: "trakt" | "manual";
    watchedAt: string; // ISO 8601
    showId: number | null;
    showTitle: string | null;
    showTranslatedName: string | null;
    seasonNumber: number | null;
    episodeNumber: number | null;
    episodeTitle: string | null;
    episodeTranslatedTitle: string | null;
    movieId: number | null;
    movieTitle: string | null;
}

export interface RestoreHistoryResult {
    ok: boolean;
    restored: number; // pushed to Trakt and the new trakt_play_id was confirmed locally
    unconfirmed: number; // pushed, but the new id couldn't be matched back (not a failure)
    failed: number;
}

// ─── Watch History Deletion Audit ──────────────────────────────────────────────

export interface HistoryDeletionEntry {
    id: number; // watch_history_deletions.id
    mediaType: "episode" | "movie";
    reason: "manual" | "duplicate-cleanup";
    deletedAt: string; // ISO 8601
    watchedAt: string | null;
    showId: number | null;
    showTitle: string | null;
    showTranslatedName: string | null;
    seasonNumber: number | null;
    episodeNumber: number | null;
    episodeTitle: string | null;
    episodeTranslatedTitle: string | null;
    movieId: number | null;
    movieTitle: string | null;
}

export interface RestoreDeletionsResult {
    ok: boolean;
    restored: number;
}

export interface WatchResetCursor {
    id: number;
    userId: number;
    showId: number;
    resetAt: string; // ISO 8601
}

// ─── Movie ────────────────────────────────────────────────────────────────────

export interface Movie {
    id: number;
    tmdbId: number | null;
    imdbId: string | null;
    traktId: number | null;
    traktSlug: string | null;
    title: string;
    overview: string | null;
    releaseDate: string | null; // YYYY-MM-DD
    runtime: number | null; // minutes
    posterPath: string | null;
    backdropPath: string | null;
    genres: string[];
    lastSyncedAt: string;
    createdAt: string;
}

export interface MovieProgress {
    movie: Movie;
    watchCount: number;
    lastWatchedAt: string | null;
}

export interface MovieWatchHistoryEntry {
    id: number;
    movieId: number;
    watchedAt: string | null;
    source: string;
}

// ─── Watchlist ────────────────────────────────────────────────────────────────

export interface WatchlistItem {
    id: number;
    userId: number;
    showId: number | null;
    movieId: number | null;
    addedAt: string;
    listedAt: string;
    notes: string | null;
}

export interface WatchlistShowItem {
    id: number;
    show: Show;
    addedAt: string;
    listedAt: string;
    notes: string | null;
}

export interface WatchlistMovieItem {
    id: number;
    movie: Movie;
    addedAt: string;
    listedAt: string;
    notes: string | null;
}

export type WatchlistItemWithMedia = WatchlistShowItem | WatchlistMovieItem;

// ─── History ──────────────────────────────────────────────────────────────────

export interface HistoryEpisodeRef {
    id: number;
    seasonNumber: number;
    episodeNumber: number;
    title: string | null;
}

export interface HistoryShowRef {
    id: number;
    title: string;
    translatedName: string | null;
    posterPath: string | null;
}

export interface HistoryMovieRef {
    id: number;
    title: string;
    posterPath: string | null;
}

export interface HistoryEntry {
    id: number;
    mediaType: "episode" | "movie";
    watchedAt: string | null;
    source: string;
    episode?: HistoryEpisodeRef;
    show?: HistoryShowRef;
    movie?: HistoryMovieRef;
}

export interface HistoryPage {
    entries: HistoryEntry[];
    total: number;
}

export interface BackupFile {
    name: string;
    fileId: string;
    sizeBytes: number;
    createdAt: string;
    provider: "gdrive" | "webdav" | "onedrive" | "s3";
}

export interface BackupRun {
    id: number;
    provider: string;
    status: "success" | "failed";
    filename: string | null;
    sizeBytes: number | null;
    fileId: string | null;
    error: string | null;
    startedAt: string;
    finishedAt: string | null;
}

export interface DeviceAuthInfo {
    device_code: string;
    user_code: string;
    verification_url: string;
    expires_in: number;
    interval: number;
}

export interface CollectionEpisodeDetail {
    episode: number;
    mediaFormat: string | null;
    resolution: string | null;
    hdr: string | null;
    audio: string | null;
    audioChannels: string | null;
    collectedAt: string | null;
}

/** Keyed by season number (as string, since JSON object keys are always strings). */
export type CollectionShowEpisodes = Record<string, CollectionEpisodeDetail[]>;

export interface ScreenTimeData {
    days: number;
    daily: Array<{ date: string; all: number; episodes: number; movies: number }>;
    totals: { all: number; episodes: number; movies: number };
    averages: { all: number; episodes: number; movies: number };
    peaks: Record<
        "morning" | "afternoon" | "evening" | "night",
        { all: number; episodes: number; movies: number }
    >;
    awake_pct: { all: number; episodes: number; movies: number };
}

export interface UserCollectionItem {
    id: number;
    mediaType: "show" | "movie" | "episode";
    showId: number | null;
    movieId: number | null;
    season: number | null;
    episode: number | null;
    mediaFormat: string | null;
    resolution: string | null;
    hdr: string | null;
    audio: string | null;
    audioChannels: string | null;
    collectedAt: string | null;
    updatedAt: string;
    title?: string;
    posterPath?: string | null;
    year?: number | null;
}
