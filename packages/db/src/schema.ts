import {
    pgTable,
    serial,
    text,
    integer,
    boolean,
    timestamp,
    jsonb,
    uniqueIndex,
    index,
    bigint,
    check,
    uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

// ─── Users ────────────────────────────────────────────────────────────────────

export const users = pgTable(
    "users",
    {
        id: serial("id").primaryKey(),
        localUsername: text("local_username"),
        localPasswordHash: text("local_password_hash"),
        traktUsername: text("trakt_username"),
        traktAccessToken: text("trakt_access_token"),
        traktRefreshToken: text("trakt_refresh_token"),
        // These physical columns are timestamp without time zone. New credential
        // writes use UTC wall time; Drizzle must not parse it in the process TZ.
        tokenExpiresAt: timestamp("token_expires_at"),
        createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
        updatedAt: timestamp("updated_at").defaultNow().notNull(),
    },
    (t) => [uniqueIndex("users_local_username_idx").on(t.localUsername)],
);

// A single-use refresh token must never be dispatched again after any outcome.
export const traktRefreshAttempts = pgTable("trakt_refresh_attempts", {
    tokenFingerprint: text("token_fingerprint").primaryKey(),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }).defaultNow().notNull(),
});

// ─── RSS push ─────────────────────────────────────────────────────────────────

import { jsonb as rssJsonb } from "drizzle-orm/pg-core";

export const rssTemplates = pgTable(
    "rss_templates",
    {
        id: serial("id").primaryKey(),
        userId: integer("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        name: text("name").notNull(),
        source: text("source").notNull(),
        config: rssJsonb("config").notNull(),
        createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    },
    (t) => [index("rss_templates_user_idx").on(t.userId)],
);

export const rssDrafts = pgTable(
    "rss_drafts",
    {
        id: serial("id").primaryKey(),
        userId: integer("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        templateId: integer("template_id")
            .notNull()
            .references(() => rssTemplates.id),
        requestId: text("request_id").notNull(),
        payloadHash: text("payload_hash").notNull(),
        feedUrlCipher: text("feed_url_cipher").notNull(),
        binding: rssJsonb("binding").notNull(),
        templateSnapshot: rssJsonb("template_snapshot").notNull(),
        status: text("status").notNull().default("draft"),
        preview: rssJsonb("preview"),
        remoteTaskId: integer("remote_task_id"),
        error: text("error"),
        createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    },
    (t) => [
        uniqueIndex("rss_drafts_user_request_idx").on(t.userId, t.requestId),
        uniqueIndex("rss_drafts_user_payload_idx").on(t.userId, t.payloadHash),
        index("rss_drafts_user_idx").on(t.userId),
    ],
);

export const rssLifecyclePolicies = pgTable(
    "rss_lifecycle_policies",
    {
        draftId: integer("draft_id")
            .primaryKey()
            .references(() => rssDrafts.id, { onDelete: "cascade" }),
        enabled: boolean("enabled").notNull().default(false),
        intervalMinutes: integer("interval_minutes").notNull().default(60),
        revision: integer("revision").notNull().default(1),
        checkSequence: integer("check_sequence").notNull().default(0),
        lastFingerprint: text("last_fingerprint"),
        lastStartedAt: timestamp("last_started_at", { withTimezone: true }),
        lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
        lastOutcome: text("last_outcome"),
        nextRunAt: timestamp("next_run_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        index("rss_lifecycle_policies_due_idx").on(t.enabled, t.nextRunAt),
        check(
            "rss_lifecycle_policies_bounds",
            sql`${t.intervalMinutes} between 5 and 1440 and ${t.revision} > 0 and ${t.checkSequence} >= 0`,
        ),
    ],
);

export const rssLifecycleChecks = pgTable(
    "rss_lifecycle_checks",
    {
        id: serial("id").primaryKey(),
        draftId: integer("draft_id")
            .notNull()
            .references(() => rssDrafts.id, { onDelete: "cascade" }),
        sequence: integer("sequence").notNull(),
        policyRevision: integer("policy_revision").notNull(),
        fingerprint: text("fingerprint").notNull(),
        decision: text("decision").notNull(),
        preview: rssJsonb("preview"),
        errorCode: text("error_code"),
        trigger: text("trigger").notNull(),
        startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        uniqueIndex("rss_lifecycle_checks_sequence_idx").on(t.draftId, t.sequence),
        index("rss_lifecycle_checks_recent_idx").on(t.draftId, t.createdAt),
        check(
            "rss_lifecycle_checks_bounds",
            sql`${t.sequence} > 0 and ${t.policyRevision} > 0 and ${t.trigger} in ('manual', 'scheduled')`,
        ),
        check(
            "rss_lifecycle_checks_readonly",
            sql`coalesce((
        (${t.decision} = 'error' and ${t.preview} is null and ${t.errorCode} = 'preview-read-failed') or
        (${t.decision} in ('pause-candidate', 'keep', 'blocked') and ${t.errorCode} is null and
        jsonb_typeof(${t.preview}) = 'object' and ${t.preview}->>'decision' = ${t.decision} and
        ${t.preview}->'readOnly' = 'true'::jsonb and ${t.preview}->'executionAllowed' = 'false'::jsonb and
        ${t.preview}->'remoteVerified' = 'false'::jsonb and ${t.preview}->>'freshness' = 'unverified')
    ), false)`,
        ),
    ],
);

export const rssPauseActions = pgTable(
    "rss_pause_actions",
    {
        id: serial("id").primaryKey(),
        userId: integer("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "restrict" }),
        operationKey: text("operation_key").notNull(),
        connectionNamespace: text("connection_namespace").notNull(),
        connectionGeneration: bigint("connection_generation", { mode: "number" }).notNull(),
        remoteTaskId: integer("remote_task_id").notNull(),
        requestDigest: text("request_digest").notNull(),
        claimToken: uuid("claim_token").notNull(),
        status: text("status").notNull().default("started"),
        resultCode: text("result_code"),
        resultPhase: text("result_phase"),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        finishedAt: timestamp("finished_at", { withTimezone: true }),
    },
    (t) => [
        uniqueIndex("rss_pause_actions_user_key_idx").on(t.userId, t.operationKey),
        uniqueIndex("rss_pause_actions_pending_target_idx")
            .on(t.userId, t.connectionNamespace, t.connectionGeneration, t.remoteTaskId)
            .where(sql`${t.status} in ('started', 'uncertain')`),
        check(
            "rss_pause_actions_bounds",
            sql`${t.userId} > 0 and ${t.remoteTaskId} between 1 and 2147483647 and
                ${t.connectionGeneration} between 1 and 9007199254740991 and
                length(${t.operationKey}) = 64 and ${t.operationKey} ~ '^[a-f0-9]{64}$' and
                length(${t.connectionNamespace}) = 64 and ${t.connectionNamespace} ~ '^[a-f0-9]{64}$' and
                length(${t.requestDigest}) = 64 and ${t.requestDigest} ~ '^[a-f0-9]{64}$'`,
        ),
        check(
            "rss_pause_actions_outcome",
            sql`coalesce((
                (${t.status} = 'started' and ${t.resultCode} is null and ${t.resultPhase} is null and ${t.finishedAt} is null) or
                (${t.status} = 'not_attempted' and ${t.resultCode} in (
                    'PAUSE_NOT_OPTED_IN', 'SCHEDULER_REBUILD_NOT_ACCEPTED', 'INVALID_INPUT',
                    'PRE_READ_FAILED', 'TARGET_NOT_UNIQUE', 'TARGET_UNSUPPORTED', 'SNAPSHOT_MISMATCH'
                ) and ${t.resultPhase} is null and ${t.finishedAt} is not null) or
                (${t.status} in ('disabled_observed_without_post', 'handler_ack_and_disabled_observed') and
                    ${t.resultCode} is null and ${t.resultPhase} is null and ${t.finishedAt} is not null) or
                (${t.status} = 'uncertain' and ${t.finishedAt} is not null and (
                    (${t.resultPhase} = 'post' and ${t.resultCode} in ('POST_EXCEPTION', 'ACK_UNACCEPTED')) or
                    (${t.resultPhase} = 'readback' and ${t.resultCode} in ('READBACK_FAILED', 'READBACK_MISMATCH')) or
                    (${t.resultPhase} = 'unknown' and ${t.resultCode} = 'ADAPTER_EXCEPTION')
                ))
            ), false)`,
        ),
    ],
);

export const rssConnections = pgTable(
    "rss_connections",
    {
        userId: integer("user_id")
            .primaryKey()
            .references(() => users.id, { onDelete: "cascade" }),
        origin: text("origin").notNull(),
        readTokenCipher: text("read_token_cipher"),
        sessionCookieCipher: text("session_cookie_cipher"),
        allowCreateDisabled: boolean("allow_create_disabled").notNull().default(false),
        revision: integer("revision").notNull().default(0),
        updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    },
    (t) => [check("rss_connections_revision_bounds", sql`${t.revision} >= 0`)],
);

export const rssExtensionKeys = pgTable(
    "rss_extension_keys",
    {
        id: serial("id").primaryKey(),
        userId: integer("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        label: text("label").notNull(),
        tokenHash: text("token_hash").notNull(),
        prefix: text("prefix").notNull(),
        expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
        revokedAt: timestamp("revoked_at", { withTimezone: true }),
        lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
        createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    },
    (t) => [
        uniqueIndex("rss_extension_keys_hash_idx").on(t.tokenHash),
        index("rss_extension_keys_user_idx").on(t.userId),
    ],
);

// ─── Shows ────────────────────────────────────────────────────────────────────

export const shows = pgTable(
    "shows",
    {
        id: serial("id").primaryKey(),
        tmdbId: integer("tmdb_id").notNull().unique(),
        tvdbId: integer("tvdb_id"),
        imdbId: text("imdb_id"),
        traktId: integer("trakt_id"),
        traktSlug: text("trakt_slug"),
        title: text("title").notNull(),
        overview: text("overview"),
        status: text("status").notNull().default("unknown"),
        firstAired: text("first_aired"),
        network: text("network"),
        genres: jsonb("genres").$type<string[]>().notNull().default([]),
        posterPath: text("poster_path"),
        backdropPath: text("backdrop_path"),
        totalEpisodes: integer("total_episodes").notNull().default(0),
        totalSeasons: integer("total_seasons").notNull().default(0),
        // Task 1.2: Multilingual fields
        originalName: text("original_name"),
        originalLanguage: text("original_language"), // e.g. "ja", "en", "ko"
        translatedName: text("translated_name"),
        translatedOverview: text("translated_overview"),
        displayLanguage: text("display_language"),
        lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }).defaultNow().notNull(),
        createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    },
    (t) => [index("shows_trakt_id_idx").on(t.traktId), index("shows_imdb_id_idx").on(t.imdbId)],
);

// ─── Seasons ─────────────────────────────────────────────────────────────────

export const seasons = pgTable(
    "seasons",
    {
        id: serial("id").primaryKey(),
        showId: integer("show_id")
            .notNull()
            .references(() => shows.id, { onDelete: "cascade" }),
        seasonNumber: integer("season_number").notNull(),
        episodeCount: integer("episode_count").notNull().default(0),
        airDate: text("air_date"),
        overview: text("overview"),
        posterPath: text("poster_path"),
    },
    (t) => [uniqueIndex("seasons_show_season_idx").on(t.showId, t.seasonNumber)],
);

// ─── Episodes ─────────────────────────────────────────────────────────────────

export const episodes = pgTable(
    "episodes",
    {
        id: serial("id").primaryKey(),
        showId: integer("show_id")
            .notNull()
            .references(() => shows.id, { onDelete: "cascade" }),
        seasonId: integer("season_id").references(() => seasons.id, {
            onDelete: "set null",
        }),
        seasonNumber: integer("season_number").notNull(),
        episodeNumber: integer("episode_number").notNull(),
        title: text("title"),
        overview: text("overview"),
        translatedTitle: text("translated_title"),
        translatedOverview: text("translated_overview"),
        runtime: integer("runtime"),
        airDate: text("air_date"),
        stillPath: text("still_path"),
        traktId: integer("trakt_id"),
        tmdbId: integer("tmdb_id"),
    },
    (t) => [
        uniqueIndex("episodes_show_s_e_idx").on(t.showId, t.seasonNumber, t.episodeNumber),
        index("episodes_show_id_idx").on(t.showId),
        index("episodes_trakt_id_idx").on(t.traktId),
    ],
);

// ─── Movies ───────────────────────────────────────────────────────────────────

export const movies = pgTable(
    "movies",
    {
        id: serial("id").primaryKey(),
        tmdbId: integer("tmdb_id").unique(),
        imdbId: text("imdb_id"),
        traktId: integer("trakt_id"),
        traktSlug: text("trakt_slug"),
        title: text("title").notNull(),
        overview: text("overview"),
        releaseDate: text("release_date"),
        runtime: integer("runtime"),
        posterPath: text("poster_path"),
        backdropPath: text("backdrop_path"),
        genres: jsonb("genres").$type<string[]>().notNull().default([]),
        lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }).defaultNow().notNull(),
        createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    },
    (t) => [index("movies_trakt_id_idx").on(t.traktId), index("movies_imdb_id_idx").on(t.imdbId)],
);

// ─── Watch History ─────────────────────────────────────────────────────────────

export const watchHistory = pgTable(
    "watch_history",
    {
        id: serial("id").primaryKey(),
        userId: integer("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        episodeId: integer("episode_id").references(() => episodes.id, {
            onDelete: "cascade",
        }),
        movieId: integer("movie_id").references(() => movies.id, {
            onDelete: "cascade",
        }),
        mediaType: text("media_type").notNull().default("episode"),
        watchedAt: timestamp("watched_at", { withTimezone: true }),
        source: text("source").notNull().default("manual"),
        traktPlayId: text("trakt_play_id").unique(),
    },
    (t) => [
        index("watch_history_user_idx").on(t.userId),
        index("watch_history_episode_idx").on(t.episodeId),
        index("watch_history_watched_at_idx").on(t.watchedAt),
        index("watch_history_movie_idx").on(t.movieId),
        // P3-T01: supports the next-episode NOT EXISTS anti-join (wh.user_id + wh.episode_id).
        index("watch_history_user_episode_idx").on(t.userId, t.episodeId),
    ],
);

// Audit trail for the two intentional-delete flows (single-entry delete,
// duplicate-audit batch remove) — a snapshot of the row written before it's
// removed from watch_history, so a mistaken delete can be recovered. FKs use
// `set null` (not cascade, unlike watch_history's own) so the audit record
// survives even if the referenced episode/movie is ever removed — mirrors
// jellyfin_delete_history's same choice for the same reason.
export const watchHistoryDeletions = pgTable(
    "watch_history_deletions",
    {
        id: serial("id").primaryKey(),
        userId: integer("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        mediaType: text("media_type").notNull(), // 'episode' | 'movie'
        episodeId: integer("episode_id").references(() => episodes.id, { onDelete: "set null" }),
        movieId: integer("movie_id").references(() => movies.id, { onDelete: "set null" }),
        watchedAt: timestamp("watched_at", { withTimezone: true }),
        traktPlayId: text("trakt_play_id"), // the id that was removed from Trakt; reference only
        source: text("source").notNull(), // the row's source before deletion
        reason: text("reason").notNull(), // 'manual' | 'duplicate-cleanup'
        deletedAt: timestamp("deleted_at", { withTimezone: true }).defaultNow().notNull(),
        restoredAt: timestamp("restored_at", { withTimezone: true }), // set once recovered
    },
    (t) => [index("whd_user_restored_idx").on(t.userId, t.restoredAt)],
);

// ─── User Show Progress (materialized cache) ───────────────────────────────────

export const userShowProgress = pgTable(
    "user_show_progress",
    {
        id: serial("id").primaryKey(),
        userId: integer("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        showId: integer("show_id")
            .notNull()
            .references(() => shows.id, { onDelete: "cascade" }),
        airedEpisodes: integer("aired_episodes").notNull().default(0),
        watchedEpisodes: integer("watched_episodes").notNull().default(0),
        nextEpisodeId: integer("next_episode_id").references(() => episodes.id, {
            onDelete: "set null",
        }),
        lastWatchedAt: timestamp("last_watched_at", { withTimezone: true }),
        completed: boolean("completed").notNull().default(false),
        updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    },
    (t) => [
        uniqueIndex("usp_user_show_idx").on(t.userId, t.showId),
        index("usp_user_idx").on(t.userId),
    ],
);

// ─── User Movie Progress (materialized cache) ─────────────────────────────────

export const userMovieProgress = pgTable(
    "user_movie_progress",
    {
        id: serial("id").primaryKey(),
        userId: integer("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        movieId: integer("movie_id")
            .notNull()
            .references(() => movies.id, { onDelete: "cascade" }),
        watchCount: integer("watch_count").notNull().default(0),
        lastWatchedAt: timestamp("last_watched_at", { withTimezone: true }),
        updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    },
    (t) => [
        uniqueIndex("ump_user_movie_idx").on(t.userId, t.movieId),
        index("ump_user_idx").on(t.userId),
    ],
);

// ─── Metadata Cache ────────────────────────────────────────────────────────────

export const metadataCache = pgTable(
    "metadata_cache",
    {
        id: serial("id").primaryKey(),
        source: text("source").notNull(),
        externalId: text("external_id").notNull(),
        data: jsonb("data").notNull(),
        cachedAt: timestamp("cached_at", { withTimezone: true }).defaultNow().notNull(),
    },
    (t) => [uniqueIndex("metadata_cache_source_id_idx").on(t.source, t.externalId)],
);

// ─── Sync State ───────────────────────────────────────────────────────────────

export const syncState = pgTable("sync_state", {
    id: serial("id").primaryKey(),
    userId: integer("user_id")
        .notNull()
        .references(() => users.id, { onDelete: "cascade" })
        .unique(),
    status: text("status").notNull().default("idle"),
    lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
    currentShow: text("current_show"),
    progress: integer("progress").notNull().default(0),
    total: integer("total").notNull().default(0),
    error: text("error"),
    // Task 7.1: Track per-show sync failures
    failedShows: jsonb("failed_shows")
        .$type<
            Array<{
                tmdbId: number;
                title: string;
                error: string;
                retryCount?: number;
                alert?: boolean;
                lastTriedAt?: string;
            }>
        >()
        .notNull()
        .default([]),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// ─── User Settings ────────────────────────────────────────────────────────────

export const userSettings = pgTable("user_settings", {
    id: serial("id").primaryKey(),
    userId: integer("user_id")
        .notNull()
        .references(() => users.id, { onDelete: "cascade" })
        .unique(),
    displayLanguage: text("display_language").notNull().default("zh-CN"),
    syncIntervalMinutes: integer("sync_interval_minutes").notNull().default(60),
    httpProxy: text("http_proxy"),
    jellyfinUrl: text("jellyfin_url"),
    jellyfinApiKey: text("jellyfin_api_key"),
    jellyfinAutoDeleteLibraryIds: text("jellyfin_auto_delete_library_ids"),
    // 删除专用的稳定账户绑定；未配置时拒删，不回退到用户名或首个用户。
    jellyfinAutoDeleteUserId: text("jellyfin_auto_delete_user_id"),
    // 自动删除总开关：默认关闭，job 开头检查；关闭时 Phase 1/2 均不执行
    jellyfinAutoDeleteEnabled: boolean("jellyfin_auto_delete_enabled").notNull().default(false),
    notificationEventTypes: text("notification_event_types"),
    // F14: 云端备份配置
    gdriveToken: text("gdrive_token"),
    webdavUrl: text("webdav_url"),
    webdavUsername: text("webdav_username"),
    webdavPassword: text("webdav_password"),
    backupAutoEnabled: boolean("backup_auto_enabled").notNull().default(false),
    backupRetentionDays: integer("backup_retention_days").notNull().default(30),
    // F14-ext: OneDrive + S3 + 定时备份
    onedriveToken: text("onedrive_token"),
    s3Endpoint: text("s3_endpoint"),
    s3Region: text("s3_region"),
    s3Bucket: text("s3_bucket"),
    s3AccessKeyId: text("s3_access_key_id"),
    s3SecretAccessKey: text("s3_secret_access_key"),
    backupScheduleHours: integer("backup_schedule_hours").notNull().default(0),
    backupActiveProvider: text("backup_active_provider"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// ─── Push Subscriptions (N2-T05) ──────────────────────────────────────────────
// Web Push subscriptions for airing reminders. One row per browser endpoint.

export const pushSubscriptions = pgTable(
    "push_subscriptions",
    {
        id: serial("id").primaryKey(),
        userId: integer("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        endpoint: text("endpoint").notNull(),
        p256dh: text("p256dh").notNull(),
        auth: text("auth").notNull(),
        createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    },
    (t) => [
        uniqueIndex("push_subscriptions_endpoint_idx").on(t.endpoint),
        index("push_subscriptions_user_id_idx").on(t.userId),
    ],
);

// ─── Watch Reset Cursors ───────────────────────────────────────────────────────

export const watchResetCursors = pgTable(
    "watch_reset_cursors",
    {
        id: serial("id").primaryKey(),
        userId: integer("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        showId: integer("show_id")
            .notNull()
            .references(() => shows.id, { onDelete: "cascade" }),
        resetAt: timestamp("reset_at", { withTimezone: true }).notNull().defaultNow(),
        createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    },
    (t) => [
        index("wrc_user_show_idx").on(t.userId, t.showId),
        index("wrc_reset_at_idx").on(t.resetAt),
    ],
);

// ─── Watchlist ────────────────────────────────────────────────────────────────

export const watchlist = pgTable(
    "watchlist",
    {
        id: serial("id").primaryKey(),
        userId: integer("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        showId: integer("show_id").references(() => shows.id, {
            onDelete: "cascade",
        }),
        movieId: integer("movie_id").references(() => movies.id, {
            onDelete: "cascade",
        }),
        addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
        listedAt: timestamp("listed_at", { withTimezone: true }).notNull(),
        notes: text("notes"),
    },
    (t) => [
        uniqueIndex("watchlist_user_show_idx").on(t.userId, t.showId),
        uniqueIndex("watchlist_user_movie_idx").on(t.userId, t.movieId),
        index("watchlist_user_id_idx").on(t.userId),
        index("watchlist_added_at_idx").on(t.addedAt),
    ],
);

// ─── User Ratings ─────────────────────────────────────────────────────────────

export const userRatings = pgTable(
    "user_ratings",
    {
        id: serial("id").primaryKey(),
        userId: integer("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        mediaType: text("media_type").notNull(), // 'show' | 'movie'
        showId: integer("show_id").references(() => shows.id, { onDelete: "cascade" }),
        movieId: integer("movie_id").references(() => movies.id, { onDelete: "cascade" }),
        rating: integer("rating").notNull(), // 1-10
        ratedAt: timestamp("rated_at", { withTimezone: true }),
        createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    },
    (t) => [
        uniqueIndex("user_ratings_show_idx").on(t.userId, t.showId),
        uniqueIndex("user_ratings_movie_idx").on(t.userId, t.movieId),
        index("user_ratings_user_idx").on(t.userId),
    ],
);

// ─── User Notes ───────────────────────────────────────────────────────────────

export const userNotes = pgTable(
    "user_notes",
    {
        id: serial("id").primaryKey(),
        userId: integer("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        mediaType: text("media_type").notNull(), // 'episode' | 'show' | 'movie'
        showId: integer("show_id").references(() => shows.id, { onDelete: "cascade" }),
        movieId: integer("movie_id").references(() => movies.id, { onDelete: "cascade" }),
        season: integer("season"),
        episode: integer("episode"),
        content: text("content").notNull().default(""),
        updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
        createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    },
    (t) => [index("user_notes_user_idx").on(t.userId)],
);

// ─── User Lists ───────────────────────────────────────────────────────────────

export const userLists = pgTable(
    "user_lists",
    {
        id: serial("id").primaryKey(),
        userId: integer("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        traktId: integer("trakt_id"),
        traktSlug: text("trakt_slug"),
        name: text("name").notNull(),
        description: text("description"),
        privacy: text("privacy").notNull().default("private"), // 'private'|'friends'|'public'
        sortBy: text("sort_by").notNull().default("rank"),
        sortHow: text("sort_how").notNull().default("asc"),
        itemCount: integer("item_count").notNull().default(0),
        updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
        createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    },
    (t) => [index("user_lists_user_idx").on(t.userId)],
);

export const userListItems = pgTable(
    "user_list_items",
    {
        id: serial("id").primaryKey(),
        userId: integer("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        listId: integer("list_id")
            .notNull()
            .references(() => userLists.id, { onDelete: "cascade" }),
        mediaType: text("media_type").notNull(), // 'show' | 'movie'
        showId: integer("show_id").references(() => shows.id, { onDelete: "cascade" }),
        movieId: integer("movie_id").references(() => movies.id, { onDelete: "cascade" }),
        rank: integer("rank"),
        notes: text("notes"),
        listedAt: timestamp("listed_at", { withTimezone: true }),
        createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    },
    (t) => [index("user_list_items_list_idx").on(t.listId)],
);

// ─── User Collection ──────────────────────────────────────────────────────────

export const userCollection = pgTable(
    "user_collection",
    {
        id: serial("id").primaryKey(),
        userId: integer("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        mediaType: text("media_type").notNull(), // 'show' | 'movie' | 'episode'
        showId: integer("show_id").references(() => shows.id, { onDelete: "cascade" }),
        movieId: integer("movie_id").references(() => movies.id, { onDelete: "cascade" }),
        season: integer("season"),
        episode: integer("episode"),
        mediaFormat: text("media_format"), // 'blu-ray'|'digital'|'dvd'|'vhs'|'betamax'|'vcd'|'laserdisc'
        resolution: text("resolution"), // 'uhd_4k'|'hd_1080p'|'hd_720p'|'sd_480p'|'sd_480i'|'sd_576p'|'sd_576i'
        hdr: text("hdr"), // 'dolby_vision'|'hdr10'|'hdr10_plus'|'hlg'
        audio: text("audio"), // 'dolby_atmos'|'dtsx'|'auro_3d'|'dolby_truehd'|etc
        audioChannels: text("audio_channels"), // '9.1'|'7.1'|'5.1'|'stereo'|'mono'
        collectedAt: timestamp("collected_at", { withTimezone: true }),
        updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
        createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    },
    (t) => [index("user_collection_user_idx").on(t.userId)],
);

// ─── Sync Runs (N4-T03) ───────────────────────────────────────────────────────
// Persists sync run summaries for diagnostics. Process-memory metrics are
// written here on finalization. Retains the most recent 100 rows; older rows
// are pruned inside finalizeSyncRun().

export const syncRuns = pgTable(
    "sync_runs",
    {
        id: serial("id").primaryKey(),
        userId: integer("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
        finishedAt: timestamp("finished_at", { withTimezone: true }),
        type: text("type").notNull().default("full"), // "full" | "incremental"
        status: text("status").notNull().default("completed"), // "completed" | "error"
        tmdbRequests: integer("tmdb_requests").notNull().default(0),
        traktRequests: integer("trakt_requests").notNull().default(0),
        retryCount: integer("retry_count").notNull().default(0),
        errorCount: integer("error_count").notNull().default(0),
        durationMs: bigint("duration_ms", { mode: "number" }),
        createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    },
    (t) => [
        index("sync_runs_user_id_idx").on(t.userId),
        index("sync_runs_started_at_idx").on(t.startedAt),
    ],
);

// ─── Backup Runs (F14) ────────────────────────────────────────────────────────

export const backupRuns = pgTable(
    "backup_runs",
    {
        id: serial("id").primaryKey(),
        userId: integer("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        provider: text("provider").notNull(), // 'gdrive' | 'webdav'
        status: text("status").notNull(), // 'success' | 'failed'
        filename: text("filename"),
        sizeBytes: bigint("size_bytes", { mode: "number" }),
        fileId: text("file_id"),
        error: text("error"),
        startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
        finishedAt: timestamp("finished_at", { withTimezone: true }),
    },
    (t) => [index("backup_runs_user_idx").on(t.userId)],
);

// ─── Jellyfin Delete Queue ──────────────────────────────────────────────────────

export const jellyfinDeleteQueue = pgTable(
    "jellyfin_delete_queue",
    {
        id: serial("id").primaryKey(),
        userId: integer("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        showId: integer("show_id").references(() => shows.id, { onDelete: "cascade" }),
        movieId: integer("movie_id").references(() => movies.id, { onDelete: "cascade" }),
        // null = 整剧删除，非 null = 指定季（仅 showId 场景使用）
        seasonNumber: integer("season_number"),
        queuedAt: timestamp("queued_at", { withTimezone: true }).defaultNow().notNull(),
    },
    (t) => [index("jdq_user_idx").on(t.userId)],
);

// ─── Jellyfin Delete Exclusions ─────────────────────────────────────────────────
// 取消入队的两种模式：mode='never' 永不自动删除；mode='defer' 推迟（deferUntil 前不入队，
// 过期行由每日 job 清理，之后重新进入两段式流程）。season_number NULL = 整剧排除。

export const jellyfinDeleteExclusions = pgTable(
    "jellyfin_delete_exclusions",
    {
        id: serial("id").primaryKey(),
        userId: integer("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        showId: integer("show_id").references(() => shows.id, { onDelete: "cascade" }),
        movieId: integer("movie_id").references(() => movies.id, { onDelete: "cascade" }),
        seasonNumber: integer("season_number"),
        mode: text("mode").notNull(), // 'never' | 'defer'
        deferUntil: timestamp("defer_until", { withTimezone: true }),
        createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    },
    (t) => [index("jde_user_idx").on(t.userId)],
);

// ─── Jellyfin Delete History ────────────────────────────────────────────────────

export const jellyfinDeleteHistory = pgTable(
    "jellyfin_delete_history",
    {
        id: serial("id").primaryKey(),
        userId: integer("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        showId: integer("show_id").references(() => shows.id, { onDelete: "set null" }),
        movieId: integer("movie_id").references(() => movies.id, { onDelete: "set null" }),
        seasonNumber: integer("season_number"),
        title: text("title").notNull(),
        status: text("status").notNull(), // 'deleted' | 'not_found' | 'failed'
        errorMessage: text("error_message"),
        processedAt: timestamp("processed_at", { withTimezone: true }).defaultNow().notNull(),
    },
    (t) => [index("jdh_user_processed_idx").on(t.userId, t.processedAt)],
);
