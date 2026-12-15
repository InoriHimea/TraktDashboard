import { Hono } from "hono";
import { getDb, shows, movies, watchlist } from "@trakt-dashboard/db";
import { eq, and, inArray, or, like } from "drizzle-orm";
import { z } from "zod";
import { getTraktClient, TraktApiError } from "../services/trakt.js";
import { validateBody } from "../lib/validate.js";
import type { SearchResult } from "@trakt-dashboard/types";

export const searchRoutes = new Hono<{ Variables: { userId: number } }>();

const watchlistAddSchema = z.object({
    type: z.enum(["show", "movie"]),
    traktId: z.number().int().positive(),
    tmdbId: z.number().int().positive().optional(),
});

// GET /api/search?q=foo&type=show|movie|all&limit=8
searchRoutes.get("/", async (c) => {
    const userId = c.get("userId");
    const q = (c.req.query("q") ?? "").trim();
    const type = c.req.query("type") ?? "all";
    const limit = Math.min(Number(c.req.query("limit") ?? "8"), 20);

    if (q.length < 2) return c.json({ data: [] });

    const db = getDb();
    const trakt = getTraktClient();
    const results: SearchResult[] = [];

    try {
        if (type === "show" || type === "all") {
            const perType = type === "all" ? Math.ceil(limit / 2) : limit;
            // 本地库优先：按英文名/中文译名/原始名匹配已入库剧集，
            // 中文译名在 Trakt 端搜不到，必须本地匹配
            const pattern = `%${q}%`;
            const localShows = await db
                .select({
                    id: shows.id,
                    traktId: shows.traktId,
                    slug: shows.traktSlug,
                    tmdbId: shows.tmdbId,
                    title: shows.title,
                    firstAired: shows.firstAired,
                    posterPath: shows.posterPath,
                })
                .from(shows)
                .where(
                    or(
                        like(shows.title, pattern),
                        like(shows.translatedName, pattern),
                        like(shows.originalName, pattern),
                    ),
                )
                .limit(perType);
            const localShowIds = localShows.map((s) => s.id);
            const localWlRows = localShowIds.length
                ? await db
                      .select({ showId: watchlist.showId })
                      .from(watchlist)
                      .where(
                          and(
                              eq(watchlist.userId, userId),
                              inArray(watchlist.showId, localShowIds),
                          ),
                      )
                : [];
            const localWlIds = new Set(localWlRows.map((w) => w.showId));
            const seenShowTraktIds = new Set<number>();
            for (const s of localShows) {
                if (s.traktId != null) seenShowTraktIds.add(s.traktId);
                const yearNum = s.firstAired ? Number(String(s.firstAired).slice(0, 4)) : null;
                results.push({
                    type: "show",
                    traktId: s.traktId ?? 0,
                    slug: s.slug ?? "",
                    title: s.title,
                    year: yearNum && Number.isFinite(yearNum) ? yearNum : null,
                    tmdbId: s.tmdbId,
                    posterPath: s.posterPath,
                    localId: s.id,
                    inWatchlist: localWlIds.has(s.id),
                });
            }

            const raw = await trakt.searchShows(userId, q, perType);
            const traktIds = raw.flatMap((r) => (r.show ? [r.show.ids.trakt] : []));

            const localRows =
                traktIds.length > 0
                    ? await db
                          .select({
                              id: shows.id,
                              traktId: shows.traktId,
                              posterPath: shows.posterPath,
                          })
                          .from(shows)
                          .where(inArray(shows.traktId, traktIds))
                    : [];
            const localMap = new Map(localRows.map((s) => [s.traktId, s]));

            const localIds = localRows.map((s) => s.id);
            const wlRows =
                localIds.length > 0
                    ? await db
                          .select({ showId: watchlist.showId })
                          .from(watchlist)
                          .where(
                              and(
                                  eq(watchlist.userId, userId),
                                  inArray(watchlist.showId, localIds),
                              ),
                          )
                    : [];
            const wlShowIds = new Set(wlRows.map((w) => w.showId));

            for (const r of raw) {
                if (!r.show) continue;
                // 本地结果已覆盖的条目不重复返回
                if (seenShowTraktIds.has(r.show.ids.trakt)) continue;
                const { trakt: traktId, slug, tmdb } = r.show.ids;
                const local = localMap.get(traktId);
                results.push({
                    type: "show",
                    traktId,
                    slug,
                    title: r.show.title,
                    year: r.show.year,
                    tmdbId: tmdb ?? null,
                    posterPath: local?.posterPath ?? null,
                    localId: local?.id ?? null,
                    inWatchlist: !!local && wlShowIds.has(local.id),
                });
            }
        }

        if (type === "movie" || type === "all") {
            const perType = type === "all" ? Math.floor(limit / 2) : limit;
            const pattern = `%${q}%`;
            const localMovies = await db
                .select({
                    id: movies.id,
                    traktId: movies.traktId,
                    slug: movies.traktSlug,
                    tmdbId: movies.tmdbId,
                    title: movies.title,
                    releaseDate: movies.releaseDate,
                    posterPath: movies.posterPath,
                })
                .from(movies)
                .where(like(movies.title, pattern))
                .limit(perType);
            const localMovieIds = localMovies.map((m) => m.id);
            const localMovieWlRows = localMovieIds.length
                ? await db
                      .select({ movieId: watchlist.movieId })
                      .from(watchlist)
                      .where(
                          and(
                              eq(watchlist.userId, userId),
                              inArray(watchlist.movieId, localMovieIds),
                          ),
                      )
                : [];
            const localMovieWlIds = new Set(localMovieWlRows.map((w) => w.movieId));
            const seenMovieTraktIds = new Set<number>();
            for (const m of localMovies) {
                if (m.traktId != null) seenMovieTraktIds.add(m.traktId);
                const yearNum = m.releaseDate ? Number(String(m.releaseDate).slice(0, 4)) : null;
                results.push({
                    type: "movie",
                    traktId: m.traktId ?? 0,
                    slug: m.slug ?? "",
                    title: m.title,
                    year: yearNum && Number.isFinite(yearNum) ? yearNum : null,
                    tmdbId: m.tmdbId,
                    posterPath: m.posterPath,
                    localId: m.id,
                    inWatchlist: localMovieWlIds.has(m.id),
                });
            }

            const raw = await trakt.searchMovies(userId, q, perType);
            const traktIds = raw.flatMap((r) => (r.movie ? [r.movie.ids.trakt] : []));

            const localRows =
                traktIds.length > 0
                    ? await db
                          .select({
                              id: movies.id,
                              traktId: movies.traktId,
                              posterPath: movies.posterPath,
                          })
                          .from(movies)
                          .where(inArray(movies.traktId, traktIds))
                    : [];
            const localMap = new Map(localRows.map((m) => [m.traktId, m]));

            const localIds = localRows.map((m) => m.id);
            const wlRows =
                localIds.length > 0
                    ? await db
                          .select({ movieId: watchlist.movieId })
                          .from(watchlist)
                          .where(
                              and(
                                  eq(watchlist.userId, userId),
                                  inArray(watchlist.movieId, localIds),
                              ),
                          )
                    : [];
            const wlMovieIds = new Set(wlRows.map((w) => w.movieId));

            for (const r of raw) {
                if (!r.movie) continue;
                if (seenMovieTraktIds.has(r.movie.ids.trakt)) continue;
                const { trakt: traktId, slug, tmdb } = r.movie.ids;
                const local = localMap.get(traktId);
                results.push({
                    type: "movie",
                    traktId,
                    slug,
                    title: r.movie.title,
                    year: r.movie.year,
                    tmdbId: tmdb ?? null,
                    posterPath: local?.posterPath ?? null,
                    localId: local?.id ?? null,
                    inWatchlist: !!local && wlMovieIds.has(local.id),
                });
            }
        }
    } catch (err) {
        if (err instanceof TraktApiError) {
            return c.json({ error: "upstream_error", data: [] }, 502);
        }
        throw err;
    }

    return c.json({ data: results });
});

// POST /api/search/watchlist-add — add by Trakt ID (item not yet in local DB)
searchRoutes.post("/watchlist-add", async (c) => {
    const userId = c.get("userId");
    const parsed = await validateBody(c, watchlistAddSchema);
    if (parsed instanceof Response) return parsed;
    const { type, traktId, tmdbId } = parsed.data;

    const trakt = getTraktClient();
    const ids: { trakt: number; tmdb?: number } = { trakt: traktId };
    if (tmdbId) ids.tmdb = tmdbId;

    await trakt.addToWatchlist(userId, type === "show" ? "shows" : "movies", ids);
    return c.json({ ok: true });
});
