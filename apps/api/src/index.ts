import { healthOnly, queueWorkerEnabled } from "./startup-mode.js";
import { Hono } from "hono";
import { appCors } from "./middleware/cors.js";
import { logger } from "hono/logger";
import { authRoutes } from "./routes/auth.js";
import { showRoutes } from "./routes/shows.js";
import { movieRoutes } from "./routes/movies.js";
import { syncRoutes } from "./routes/sync.js";
import { statsRoutes } from "./routes/stats.js";
import { settingsRoutes } from "./routes/settings.js";
import { imgRoutes } from "./routes/img.js";
import { traktRoutes } from "./routes/trakt.js";
import { watchlistRoutes } from "./routes/watchlist.js";
import { calendarRoutes } from "./routes/calendar.js";
import { historyRoutes } from "./routes/history.js";
import { notificationRoutes } from "./routes/notifications.js";
import { jellyfinRoutes } from "./routes/jellyfin.js";
import { searchRoutes } from "./routes/search.js";
import { ratingsRoutes } from "./routes/ratings.js";
import { discoverRoutes } from "./routes/discover.js";
import { notesRoutes } from "./routes/notes.js";
import { listsRoutes } from "./routes/lists.js";
import { collectionRoutes } from "./routes/collection.js";
import { backupRoutes } from "./routes/backup.js";
import { systemRoutes } from "./routes/system.js";
import { authMiddleware } from "./middleware/auth.js";
import { startScheduler } from "./jobs/scheduler.js";
import { startRssLifecyclePlanner } from "./jobs/rss-lifecycle-planner.js";
import { encryptLegacyTokensAtRest } from "./lib/token-migration.js";
import { runMigrations } from "@trakt-dashboard/db";

import { rssRoutes, rssExtensionRoutes } from "./routes/rss.js";

const app = new Hono();

if (healthOnly) {
    // A cutover probe must not serve routes that can write or refresh credentials.
    app.use("*", async (c, next) => {
        if (c.req.method !== "GET" || c.req.path !== "/health") {
            return c.json({ error: "API is in health-only mode" }, 503);
        }
        await next();
    });
}
app.use("*", logger());
app.use("*", appCors);

// Public routes
app.route("/auth", authRoutes);
app.get("/health", (c) =>
    c.json({
        ok: true,
        ts: new Date().toISOString(),
        ...(healthOnly ? { mode: "health-only" } : {}),
    }),
);
app.route("/rss-extension", rssExtensionRoutes);

// Protected routes
const api = new Hono();
api.use("*", authMiddleware);
api.route("/shows", showRoutes);
api.route("/movies", movieRoutes);
api.route("/rss", rssRoutes);
api.route("/sync", syncRoutes);
api.route("/stats", statsRoutes);
api.route("/settings", settingsRoutes);
api.route("/img", imgRoutes);
api.route("/trakt", traktRoutes);
api.route("/watchlist", watchlistRoutes);
api.route("/calendar", calendarRoutes);
api.route("/history", historyRoutes);
api.route("/notifications", notificationRoutes);
api.route("/jellyfin", jellyfinRoutes);
api.route("/search", searchRoutes);
api.route("/ratings", ratingsRoutes);
api.route("/discover", discoverRoutes);
api.route("/notes", notesRoutes);
api.route("/lists", listsRoutes);
api.route("/collection", collectionRoutes);
api.route("/backup", backupRoutes);
api.route("/system", systemRoutes);

app.route("/api", api);

// 404
app.notFound((c) => c.json({ error: "not found" }, 404));
app.onError((err, c) => {
    console.error(err);
    return c.json({ error: err.message }, 500);
});

const port = parseInt(process.env.API_PORT || "3001");

if (!healthOnly) {
    // Exit on migration failure rather than serving against a broken schema.
    await runMigrations().catch((err) => {
        console.error("[db] Migration failed — shutting down to prevent schema mismatch:", err);
        process.exit(1);
    });

    // Independent, default-off local advice; does not execute NAS tasks.
    startRssLifecyclePlanner();
    if (queueWorkerEnabled) {
        startScheduler().catch((err) => {
            console.error("[scheduler] Failed to start:", err);
        });
    }
    encryptLegacyTokensAtRest()
        .then((n) => {
            if (n > 0)
                console.log(`[security] Encrypted ${n} legacy plaintext token row(s) at rest`);
        })
        .catch((err) => console.error("[security] Token at-rest migration failed:", err));
}

console.log(`🚀 API running on http://localhost:${port}`);

export default {
    port,
    fetch: app.fetch,
};
