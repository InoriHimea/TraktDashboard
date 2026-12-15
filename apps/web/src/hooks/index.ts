// Task 9.3: Update hooks with concrete return types
import { useQuery, useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "../lib/queryKeys";
import type {
    AuthStatus,
    ShowProgress,
    PaginatedResponse,
    SyncState,
    SyncDebugState,
    StatsOverview,
    UserSettings,
    NowPlayingEpisode,
    EpisodeDetailData,
    WatchHistoryEntry,
    MovieProgress,
    MovieWatchHistoryEntry,
    CalendarEpisode,
    HistoryPage,
    JellyfinEpisode,
    JellyfinMovie,
    JellyfinNowPlaying,
    JellyfinLibrarySummary,
    JellyfinActivityEntry,
    JellyfinStatsTopContent,
    JellyfinHeatmapCell,
    JellyfinDeleteQueueEntry,
    JellyfinDeleteHistoryEntry,
    JellyfinDeleteExclusion,
    DiscoverItem,
    UpNextItem,
    UserRating,
    UserNote,
    UserList,
    UserListItem,
    UserCollectionItem,
    CollectionShowEpisodes,
    TraktOfficialStats,
    HistoryDuplicateGroup,
    RestorableHistoryEntry,
    HistoryDeletionEntry,
} from "@trakt-dashboard/types";
import { api } from "../lib/api";

export function useAuth() {
    return useQuery<AuthStatus>({
        queryKey: queryKeys.auth,
        queryFn: api.auth.me,
        staleTime: 1000 * 60 * 5,
    });
}

export function useLogout() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: api.auth.logout,
        onSuccess: () => {
            // Set auth to false immediately (no invalidate to avoid race condition)
            qc.setQueryData<AuthStatus>(queryKeys.auth, {
                authenticated: false,
                user: null,
            });
            // Clear related query data
            qc.removeQueries({ queryKey: queryKeys.showsProgress.all });
            qc.removeQueries({ queryKey: queryKeys.stats });
        },
    });
}

export function useSyncStatus() {
    return useQuery<SyncState>({
        queryKey: queryKeys.syncStatus,
        queryFn: () => api.sync.status().then((r) => r.data),
        refetchInterval: (q) => {
            const status = q.state.data?.status;
            return status === "running" ? 1500 : 30000;
        },
    });
}

export function useTriggerSync() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: api.sync.trigger,
        onSuccess: () => {
            // Invalidate immediately; useSyncStatus has its own refetchInterval for polling
            qc.invalidateQueries({ queryKey: queryKeys.syncStatus });
        },
    });
}

export function useTriggerFullSync() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: api.sync.full,
        onSuccess: () => {
            // Invalidate immediately; useSyncStatus has its own refetchInterval for polling
            qc.invalidateQueries({ queryKey: queryKeys.syncStatus });
        },
    });
}

export function useSyncDebug(enabled: boolean) {
    return useQuery<SyncDebugState>({
        queryKey: queryKeys.syncDebug,
        queryFn: () => api.sync.debug().then((r) => r.data),
        enabled,
        refetchInterval: enabled ? 2000 : false,
    });
}

// Infinite list: fetches pages of 50 until the API total is exhausted,
// so shows beyond the first page (e.g. 180+ watched shows) are reachable.
export function useShowsProgress(filter: string, search: string, limit = 50) {
    return useInfiniteQuery<PaginatedResponse<ShowProgress>>({
        queryKey: [...queryKeys.showsProgress.all, filter, search, limit, "infinite"],
        queryFn: ({ pageParam }) => api.shows.progress(filter, search, limit, pageParam as number),
        getNextPageParam: (lastPage, allPages) => {
            const loaded = allPages.reduce((n, p) => n + p.data.length, 0);
            return loaded < lastPage.total ? loaded : undefined;
        },
        initialPageParam: 0,
        staleTime: 1000 * 60,
    });
}

export function useShowDetail(id: number) {
    return useQuery<ShowProgress>({
        queryKey: queryKeys.showDetail(id),
        queryFn: () => api.shows.detail(id).then((r) => r.data),
        enabled: id > 0,
    });
}

export function useForceSync(showId: number) {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: () => api.shows.forceSync(showId),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.showDetail(showId) });
            qc.invalidateQueries({ queryKey: queryKeys.showsProgress.all });
            qc.invalidateQueries({ queryKey: queryKeys.syncStatus });
        },
    });
}

export function useStats() {
    return useQuery<StatsOverview>({
        queryKey: queryKeys.stats,
        queryFn: () => api.stats.overview().then((r) => r.data),
        staleTime: 1000 * 60 * 5,
    });
}

export function useTraktStats() {
    return useQuery<TraktOfficialStats>({
        queryKey: ["traktStats"],
        queryFn: () => api.trakt.stats().then((r) => r.data),
        staleTime: 1000 * 60 * 15,
    });
}

export function useCalendar(before = 14, after = 30) {
    return useQuery<Record<string, CalendarEpisode[]>>({
        queryKey: queryKeys.calendar(before, after),
        queryFn: () => api.calendar.list(before, after).then((r) => r.data),
        staleTime: 1000 * 60 * 5,
    });
}

export function useSettings() {
    return useQuery<UserSettings>({
        queryKey: queryKeys.settings,
        queryFn: () => api.settings.get().then((r) => r.data),
        staleTime: 1000 * 60 * 5,
    });
}

export function useUpdateSettings() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: (body: Partial<Omit<UserSettings, "userId">>) => api.settings.update(body),
        onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.settings }),
    });
}

export function useNowPlaying(): {
    data: NowPlayingEpisode | null;
    isWatching: boolean;
    isLoading: boolean;
    error: Error | null;
} {
    const query = useQuery<NowPlayingEpisode | null, Error>({
        queryKey: queryKeys.nowPlaying,
        queryFn: () => api.trakt.watching().then((r) => r.data),
        refetchInterval: 30_000,
        staleTime: 25_000,
        // Retain last successful data on error (React Query default behaviour with placeholderData)
        placeholderData: (prev) => prev,
    });

    return {
        data: query.data ?? null,
        isWatching: query.data != null,
        isLoading: query.isLoading,
        error: query.error,
    };
}

// ─── Episode Detail Hooks ─────────────────────────────────────────────────────

export function useEpisodeDetail(showId: number, season: number, episode: number) {
    return useQuery<EpisodeDetailData>({
        queryKey: queryKeys.episodeDetail.byEp(showId, season, episode),
        queryFn: () => api.episodes.detail(showId, season, episode).then((r) => r.data),
        enabled: showId > 0 && season >= 0 && episode > 0,
        staleTime: 1000 * 60 * 5,
    });
}

export function useMarkWatched(showId: number, season: number, episode: number) {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: (watchedAt: string | null) =>
            api.episodes.watch(showId, season, episode, watchedAt),
        onSuccess: () => {
            qc.invalidateQueries({
                queryKey: queryKeys.episodeDetail.byEp(showId, season, episode),
            });
            qc.invalidateQueries({ queryKey: queryKeys.showDetail(showId) });
        },
    });
}

export function useEpisodeHistory(showId: number, season: number, episode: number) {
    return useQuery<WatchHistoryEntry[]>({
        queryKey: queryKeys.episodeHistory.byEp(showId, season, episode),
        queryFn: () => api.episodes.history(showId, season, episode).then((r) => r.data),
        enabled: showId > 0 && season >= 0 && episode > 0,
    });
}

export function useShowHistory(showId: number) {
    return useQuery<WatchHistoryEntry[]>({
        queryKey: queryKeys.showHistory(showId),
        queryFn: () => api.shows.history(showId).then((r) => r.data),
        enabled: showId > 0,
    });
}

export function useDeleteHistory(showId: number, season?: number, episode?: number) {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: (historyId: number) => api.shows.deleteHistory(showId, historyId),
        onSuccess: () => {
            // Narrow invalidation scope: only invalidate queries related to the affected show/episode
            if (season !== undefined && episode !== undefined) {
                qc.invalidateQueries({
                    queryKey: queryKeys.episodeHistory.byEp(showId, season, episode),
                });
                qc.invalidateQueries({
                    queryKey: queryKeys.episodeDetail.byEp(showId, season, episode),
                });
            } else {
                // If no specific episode, invalidate all episode-related queries for this show
                qc.invalidateQueries({ queryKey: queryKeys.episodeHistory.all });
                qc.invalidateQueries({ queryKey: queryKeys.episodeDetail.all });
            }
            // Always invalidate show-level queries
            qc.invalidateQueries({ queryKey: queryKeys.showHistory(showId) });
            qc.invalidateQueries({ queryKey: queryKeys.showDetail(showId) });
        },
    });
}

export function useResetProgress(showId: number) {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: () => api.shows.reset(showId),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.showDetail(showId) });
            qc.invalidateQueries({ queryKey: queryKeys.showsProgress.all });
        },
    });
}

// ─── Movie Hooks ──────────────────────────────────────────────────────────────

export function useMoviesProgress(filter: string, search: string, limit = 50) {
    return useInfiniteQuery<PaginatedResponse<MovieProgress>>({
        queryKey: [...queryKeys.moviesProgress.all, filter, search, limit, "infinite"],
        queryFn: ({ pageParam }) => api.movies.progress(filter, search, limit, pageParam as number),
        getNextPageParam: (lastPage, allPages) => {
            const loaded = allPages.reduce((n, p) => n + p.data.length, 0);
            return loaded < lastPage.total ? loaded : undefined;
        },
        initialPageParam: 0,
        staleTime: 1000 * 60,
    });
}

export function useMovieDetail(id: number) {
    return useQuery<MovieProgress>({
        queryKey: queryKeys.movieDetail(id),
        queryFn: () => api.movies.detail(id).then((r) => r.data),
        enabled: id > 0,
    });
}

export function useMovieHistory(id: number) {
    return useQuery<MovieWatchHistoryEntry[]>({
        queryKey: queryKeys.movieHistory(id),
        queryFn: () => api.movies.history(id).then((r) => r.data),
        enabled: id > 0,
    });
}

export function useMarkMovieWatched(id: number) {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: (watchedAt: string | null) => api.movies.watch(id, watchedAt),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.movieDetail(id) });
            qc.invalidateQueries({ queryKey: queryKeys.movieHistory(id) });
            qc.invalidateQueries({ queryKey: queryKeys.moviesProgress.all });
        },
    });
}

export function useDeleteMovieHistory(id: number) {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: (historyId: number) => api.movies.deleteHistory(id, historyId),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.movieHistory(id) });
            qc.invalidateQueries({ queryKey: queryKeys.movieDetail(id) });
            qc.invalidateQueries({ queryKey: queryKeys.moviesProgress.all });
        },
    });
}

export function useMarkSeasonWatched(showId: number) {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: ({ season, watchedAt }: { season: number; watchedAt?: string | null }) =>
            api.shows.markSeasonWatched(showId, season, watchedAt),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.showDetail(showId) });
            qc.invalidateQueries({ queryKey: queryKeys.showsProgress.all });
        },
    });
}

// ─── History Hooks ────────────────────────────────────────────────────────────

const HISTORY_PAGE_SIZE = 50;

export function useInfiniteHistory(
    mediaType: "all" | "episode" | "movie" = "all",
    startDate?: string,
    endDate?: string,
) {
    return useInfiniteQuery<HistoryPage>({
        queryKey: queryKeys.history.infinite(mediaType, startDate, endDate),
        queryFn: ({ pageParam }) =>
            api.history
                .list(mediaType, startDate, endDate, HISTORY_PAGE_SIZE, pageParam as number)
                .then((r) => r.data),
        getNextPageParam: (lastPage, allPages) => {
            const loaded = allPages.flatMap((p) => p.entries).length;
            return loaded < lastPage.total ? loaded : undefined;
        },
        initialPageParam: 0,
        staleTime: 1000 * 60,
    });
}

export function useHistoryDuplicates(windowHours?: number) {
    return useQuery<{ groups: HistoryDuplicateGroup[]; windowHours: number }>({
        queryKey: queryKeys.historyDuplicates.list(windowHours),
        queryFn: () => api.history.duplicates.list(windowHours).then((r) => r.data),
    });
}

export function useRemoveHistoryDuplicates() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: (ids: number[]) => api.history.duplicates.remove(ids),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.historyDuplicates.all });
            qc.invalidateQueries({ queryKey: queryKeys.history.all });
            qc.invalidateQueries({ queryKey: queryKeys.showsProgress.all });
            qc.invalidateQueries({ queryKey: queryKeys.moviesProgress.all });
        },
    });
}

export function useRestorableHistory(includeManual: boolean) {
    return useQuery<{ entries: RestorableHistoryEntry[] }>({
        queryKey: queryKeys.historyRestorable.list(includeManual),
        queryFn: () => api.history.restorable.list(includeManual).then((r) => r.data),
    });
}

export function useRestoreHistory() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: (ids: number[]) => api.history.restorable.restore(ids),
        onSuccess: () => {
            // Local row counts are unchanged by a restore (the row already existed
            // locally) — only its source/trakt_play_id may have changed, so there's
            // no need to invalidate progress queries the way delete does.
            qc.invalidateQueries({ queryKey: queryKeys.historyRestorable.all });
            qc.invalidateQueries({ queryKey: queryKeys.history.all });
        },
    });
}

export function useHistoryDeletions() {
    return useQuery<{ entries: HistoryDeletionEntry[] }>({
        queryKey: queryKeys.historyDeletions.list(),
        queryFn: () => api.history.deletions.list().then((r) => r.data),
    });
}

export function useRestoreFromDeletions() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: (ids: number[]) => api.history.deletions.restore(ids),
        onSuccess: () => {
            // Unlike useRestoreHistory, this DOES change local row counts (a new
            // watch_history row is created), so progress needs invalidating too.
            qc.invalidateQueries({ queryKey: queryKeys.historyDeletions.all });
            qc.invalidateQueries({ queryKey: queryKeys.history.all });
            qc.invalidateQueries({ queryKey: queryKeys.showsProgress.all });
            qc.invalidateQueries({ queryKey: queryKeys.moviesProgress.all });
        },
    });
}

// ─── Watchlist Hooks ─────────────────────────────────────────────────────────
export function useWatchlist(type?: "shows" | "movies") {
    return useQuery({
        queryKey: queryKeys.watchlist.byType(type),
        queryFn: () => api.watchlist.list(type).then((r) => r.data),
        staleTime: 1000 * 60,
    });
}

export function useAddToWatchlist() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: ({ type, id, notes }: { type: "show" | "movie"; id: number; notes?: string }) =>
            api.watchlist.add(type, id, notes),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.watchlist.all });
        },
    });
}

export function useRemoveFromWatchlist() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: (id: number) => api.watchlist.remove(id),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.watchlist.all });
        },
    });
}

export function useJellyfinEpisode(
    showTmdbId: number | null | undefined,
    season: number,
    episode: number,
) {
    return useQuery<JellyfinEpisode | null>({
        queryKey: ["jellyfin-episode", showTmdbId, season, episode],
        queryFn: () => api.jellyfin.episode(showTmdbId!, season, episode).then((r) => r.data),
        enabled: showTmdbId != null && showTmdbId > 0,
        staleTime: 1000 * 60 * 10,
        retry: false,
    });
}

export function useJellyfinMovie(movieTmdbId: number | null | undefined) {
    return useQuery<JellyfinMovie | null>({
        queryKey: ["jellyfin-movie", movieTmdbId],
        queryFn: () => api.jellyfin.movie(movieTmdbId!).then((r) => r.data),
        enabled: movieTmdbId != null && movieTmdbId > 0,
        staleTime: 1000 * 60 * 10,
        retry: false,
    });
}

export function useJellyfinSeason(showTmdbId: number | null | undefined, season: number) {
    return useQuery<JellyfinEpisode[]>({
        queryKey: ["jellyfin-season", showTmdbId, season],
        queryFn: () => api.jellyfin.seasonEpisodes(showTmdbId!, season).then((r) => r.data ?? []),
        enabled: showTmdbId != null && showTmdbId > 0,
        staleTime: 0,
        retry: false,
    });
}

export function useDeleteJellyfinSeason() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: ({ showTmdbId, season }: { showTmdbId: number; season: number }) =>
            api.jellyfin.deleteSeasonEpisodes(showTmdbId, season),
        onSuccess: (_data, { showTmdbId }) => {
            qc.invalidateQueries({ queryKey: ["jellyfin-season", showTmdbId] });
        },
    });
}

// ─── Jellyfin Auto-Delete Queue / History ─────────────────────────────────────

export function useJellyfinDeleteQueue() {
    return useQuery<JellyfinDeleteQueueEntry[]>({
        queryKey: queryKeys.jellyfinDeleteQueue,
        queryFn: () => api.jellyfin.deleteQueue().then((r) => r.data),
        staleTime: 1000 * 60,
    });
}

export function useDeferJellyfinDelete() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: (id: number) => api.jellyfin.deferDeleteQueue(id),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.jellyfinDeleteQueue });
            qc.invalidateQueries({ queryKey: queryKeys.jellyfinDeleteExclusions });
        },
    });
}

export function useNeverJellyfinDelete() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: (id: number) => api.jellyfin.neverDeleteQueue(id),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.jellyfinDeleteQueue });
            qc.invalidateQueries({ queryKey: queryKeys.jellyfinDeleteExclusions });
        },
    });
}

export function useDeleteNowJellyfinDelete() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: (id: number) => api.jellyfin.deleteQueueNow(id),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.jellyfinDeleteQueue });
            qc.invalidateQueries({ queryKey: queryKeys.jellyfinDeleteHistory(20) });
        },
    });
}

export function useJellyfinDeleteExclusions() {
    return useQuery<JellyfinDeleteExclusion[]>({
        queryKey: queryKeys.jellyfinDeleteExclusions,
        queryFn: () => api.jellyfin.deleteExclusions().then((r) => r.data),
        staleTime: 1000 * 60,
    });
}

export function useCreateJellyfinExclusion() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: (body: { showId?: number; movieId?: number; seasonNumber?: number | null }) =>
            api.jellyfin.createDeleteExclusion(body),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.jellyfinDeleteExclusions });
            qc.invalidateQueries({ queryKey: queryKeys.jellyfinDeleteQueue });
        },
    });
}

export function useRemoveJellyfinExclusion() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: (id: number) => api.jellyfin.removeDeleteExclusion(id),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.jellyfinDeleteExclusions });
            qc.invalidateQueries({ queryKey: queryKeys.jellyfinDeleteQueue });
        },
    });
}

export function useJellyfinDeleteHistory(limit = 20) {
    return useQuery<JellyfinDeleteHistoryEntry[]>({
        queryKey: queryKeys.jellyfinDeleteHistory(limit),
        queryFn: () => api.jellyfin.deleteHistory(limit).then((r) => r.data),
        staleTime: 1000 * 60,
    });
}

export function useDeleteJellyfinItem() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: (jellyfinItemId: string) => api.jellyfin.deleteItem(jellyfinItemId),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: ["jellyfin-episode"] });
            qc.invalidateQueries({ queryKey: ["jellyfin-movie"] });
        },
    });
}

export function useUpNext() {
    return useQuery<UpNextItem[]>({
        queryKey: queryKeys.upNext,
        queryFn: () => api.shows.upNext().then((r) => r.data),
        staleTime: 1000 * 60 * 2,
    });
}

export function useRatings() {
    return useQuery<UserRating[]>({
        queryKey: queryKeys.ratings,
        queryFn: () => api.ratings.list("all").then((r) => r.data),
        staleTime: 1000 * 60 * 5,
    });
}

export function useSetRating() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: ({
            type,
            localId,
            rating,
        }: {
            type: "show" | "movie";
            localId: number;
            rating: number;
        }) => api.ratings.set(type, localId, rating),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.ratings });
        },
    });
}

export function useRemoveRating() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: ({ type, localId }: { type: "show" | "movie"; localId: number }) =>
            api.ratings.remove(type, localId),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.ratings });
        },
    });
}

export function useDiscover(mediaType: "show" | "movie", tab: "trending" | "popular") {
    return useQuery<DiscoverItem[]>({
        queryKey: queryKeys.discover.list(mediaType, tab),
        queryFn: () => api.discover.list(mediaType, tab).then((r) => r.data),
        staleTime: 1000 * 60 * 5,
    });
}

export function useJellyfinNowPlaying() {
    return useQuery<JellyfinNowPlaying | null>({
        queryKey: queryKeys.jellyfinNowPlaying,
        queryFn: () => api.jellyfin.nowPlaying().then((r) => r.data ?? null),
        refetchInterval: 30_000,
        staleTime: 25_000,
        placeholderData: (prev) => prev,
        retry: false,
    });
}

export function useMarkEpisodeWatched() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: ({
            showId,
            seasonNumber,
            episodeNumber,
        }: {
            showId: number;
            seasonNumber: number;
            episodeNumber: number;
        }) => api.episodes.watch(showId, seasonNumber, episodeNumber, new Date().toISOString()),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.upNext });
            qc.invalidateQueries({ queryKey: queryKeys.showsProgress.all });
        },
    });
}

export function useNote(params: {
    mediaType: "episode" | "show" | "movie";
    showId?: number;
    movieId?: number;
    season?: number;
    episode?: number;
}) {
    return useQuery<UserNote | null>({
        queryKey: queryKeys.notes.get(
            params.mediaType,
            params.showId,
            params.movieId,
            params.season,
            params.episode,
        ),
        queryFn: () => api.notes.get(params).then((r) => r.data ?? null),
        staleTime: 1000 * 60 * 2,
    });
}

export function useUpsertNote() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: (body: Parameters<typeof api.notes.upsert>[0]) => api.notes.upsert(body),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.notes.all });
        },
    });
}

export function useDeleteNote() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: (id: number) => api.notes.delete(id),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.notes.all });
        },
    });
}

// ── Lists ─────────────────────────────────────────────────────────────────────

export function useLists() {
    return useQuery<UserList[]>({
        queryKey: queryKeys.lists.all,
        queryFn: () => api.lists.getAll().then((r) => r.data),
        staleTime: 1000 * 60 * 2,
    });
}

export function useListItems(listId: number | null) {
    return useQuery<UserListItem[]>({
        queryKey: queryKeys.lists.items(listId ?? 0),
        queryFn: () => api.lists.getItems(listId!).then((r) => r.data),
        enabled: listId != null,
        staleTime: 1000 * 60,
    });
}

export function useCreateList() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: (body: { name: string; description?: string; privacy?: string }) =>
            api.lists.create(body),
        onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.lists.all }),
    });
}

export function useUpdateList() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: ({
            id,
            ...body
        }: {
            id: number;
            name?: string;
            description?: string;
            privacy?: string;
        }) => api.lists.update(id, body),
        onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.lists.all }),
    });
}

export function useDeleteList() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: (id: number) => api.lists.delete(id),
        onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.lists.all }),
    });
}

export function useAddListItem() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: ({
            listId,
            ...body
        }: {
            listId: number;
            mediaType: "show" | "movie";
            localId: number;
            notes?: string;
        }) => api.lists.addItem(listId, body),
        onSuccess: (_data, vars) => {
            qc.invalidateQueries({ queryKey: queryKeys.lists.items(vars.listId) });
            qc.invalidateQueries({ queryKey: queryKeys.lists.all });
        },
    });
}

export function useRemoveListItem() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: ({ listId, itemId }: { listId: number; itemId: number }) =>
            api.lists.removeItem(listId, itemId),
        onSuccess: (_data, vars) => {
            qc.invalidateQueries({ queryKey: queryKeys.lists.items(vars.listId) });
            qc.invalidateQueries({ queryKey: queryKeys.lists.all });
        },
    });
}

export function useSyncLists() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: () => api.lists.sync(),
        onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.lists.all }),
    });
}

// ── Collection ────────────────────────────────────────────────────────────────

export function useCollection(type: "all" | "show" | "movie" = "all") {
    return useQuery<UserCollectionItem[]>({
        queryKey: queryKeys.collection.byType(type),
        queryFn: () => api.collection.getAll(type).then((r) => r.data),
        staleTime: 1000 * 60 * 5,
    });
}

export function useCollectionCheck(params: { showId?: number; movieId?: number }) {
    return useQuery<{ inCollection: boolean }>({
        queryKey: queryKeys.collection.check(params.showId, params.movieId),
        queryFn: () => api.collection.check(params),
        enabled: !!(params.showId || params.movieId),
        staleTime: 1000 * 60 * 2,
    });
}

export function useSyncCollection() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: () => api.collection.sync(),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.collection.all });
            // check keys live under a different prefix; invalidate them explicitly so
            // "in collection" indicators refresh after new items are pulled in.
            qc.invalidateQueries({ queryKey: queryKeys.collection.checkAll });
            // capacity is under a separate key family — must be invalidated explicitly
            qc.invalidateQueries({ queryKey: queryKeys.collection.capacity });
        },
    });
}

export function useClearRemoteCollection() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: () => api.collection.clearRemote(),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.collection.capacity });
            // Local archive is add-only and stays untouched, but invalidate the list
            // and check queries so UI reflects that remote is now empty.
            qc.invalidateQueries({ queryKey: queryKeys.collection.all });
            qc.invalidateQueries({ queryKey: queryKeys.collection.checkAll });
        },
    });
}

export function useRemoveCollectionItem() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: (id: number) => api.collection.remove(id),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.collection.all });
            qc.invalidateQueries({ queryKey: queryKeys.collection.checkAll });
        },
    });
}

export function useCollectionCapacity(enabled = true) {
    return useQuery<{
        used: number;
        limit: number;
        pct: number;
        nearLimit: boolean;
        limitIsDefault?: boolean;
    }>({
        queryKey: queryKeys.collection.capacity,
        queryFn: () => api.collection.capacity().then((r) => r.data),
        enabled,
        staleTime: 1000 * 60 * 10,
    });
}

export function usePruneRemoteCollection() {
    const qc = useQueryClient();
    return useMutation({
        mutationFn: (targetPct?: number) => api.collection.pruneRemote(targetPct),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: queryKeys.collection.capacity });
            qc.invalidateQueries({ queryKey: queryKeys.collection.all });
            qc.invalidateQueries({ queryKey: queryKeys.collection.checkAll });
        },
    });
}

export function useCollectionShowEpisodes(showId: number | null) {
    return useQuery<CollectionShowEpisodes>({
        queryKey: queryKeys.collection.showEpisodes(showId ?? 0),
        queryFn: () => api.collection.getShowEpisodes(showId!).then((r) => r.data),
        enabled: showId !== null,
        staleTime: 1000 * 60 * 5,
    });
}

export function useSystemMetrics() {
    return useQuery({
        queryKey: ["system-metrics"],
        queryFn: () => api.system.metrics().then((r) => r.data),
        refetchInterval: 10_000,
        staleTime: 5_000,
    });
}

export function useScreenTime(days = 7) {
    return useQuery({
        queryKey: ["screen-time", days],
        queryFn: () => api.stats.screenTime(days).then((r) => r.data),
        staleTime: 1000 * 60 * 5,
    });
}

// ─── Jellyfin Stats ───────────────────────────────────────────────────────────

export function useJellyfinStatsOverview(enabled = true) {
    return useQuery<JellyfinLibrarySummary | null>({
        queryKey: ["jellyfin-stats-overview"],
        queryFn: () => api.jellyfin.statsOverview().then((r) => r.data ?? null),
        enabled,
        staleTime: 1000 * 60 * 5,
        retry: false,
    });
}

export function useJellyfinStatsActivity(limit = 50, enabled = true) {
    return useQuery<JellyfinActivityEntry[]>({
        queryKey: ["jellyfin-stats-activity", limit],
        queryFn: () => api.jellyfin.statsActivity(limit).then((r) => r.data ?? []),
        enabled,
        staleTime: 1000 * 60 * 2,
        retry: false,
    });
}

export function useJellyfinStatsTopContent(enabled = true) {
    return useQuery<JellyfinStatsTopContent>({
        queryKey: ["jellyfin-stats-top-content"],
        queryFn: () =>
            api.jellyfin.statsTopContent().then((r) => r.data ?? { movies: [], series: [] }),
        enabled,
        staleTime: 1000 * 60 * 10,
        retry: false,
    });
}

export function useJellyfinStatsHeatmap(enabled = true) {
    return useQuery<JellyfinHeatmapCell[]>({
        queryKey: ["jellyfin-stats-heatmap"],
        queryFn: () => api.jellyfin.statsHeatmap().then((r) => r.data ?? []),
        enabled,
        staleTime: 1000 * 60 * 10,
        retry: false,
    });
}
