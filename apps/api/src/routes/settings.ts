import { Hono } from "hono";
import { getDb, userSettings } from "@trakt-dashboard/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { normalizeJellyfinDeleteUserId } from "../lib/jellyfin-delete-user-id.js";
import { jellyfinDeleteBindingRevision } from "../lib/jellyfin-delete-binding.js";
import { z } from "zod";
import { registerUserSyncJob } from "../jobs/scheduler.js";
import { validateBody } from "../lib/validate.js";
import { encryptToken, decryptToken } from "../lib/encrypt.js";
import { resolveApiSecret } from "../lib/secret.js";
import { jellyfinFetch } from "../services/jellyfin.js";

export const settingsRoutes = new Hono<{ Variables: { userId: number } }>();

function resolveIncomingApiKey(
    incoming: string | null | undefined,
    existing: string | null,
): string | null {
    if (incoming === undefined) return existing;
    if (incoming === null || incoming === "") return null;
    if (incoming === "***") return existing;
    return encryptToken(incoming, resolveApiSecret());
}

const NOTIFICATION_EVENT_TYPES = [
    "series_premiere",
    "season_premiere",
    "finale",
    "regular",
] as const;
type NotificationEventType = (typeof NOTIFICATION_EVENT_TYPES)[number];
const DEFAULT_NOTIFICATION_TYPES: NotificationEventType[] = [
    "series_premiere",
    "season_premiere",
    "finale",
    "regular",
];

function parseNotificationEventTypes(raw: string | null | undefined): NotificationEventType[] {
    if (!raw) return DEFAULT_NOTIFICATION_TYPES;
    try {
        const parsed = JSON.parse(raw) as unknown[];
        const valid = parsed.filter(
            (v): v is NotificationEventType =>
                typeof v === "string" &&
                (NOTIFICATION_EVENT_TYPES as readonly string[]).includes(v),
        );
        return valid.length > 0 ? valid : DEFAULT_NOTIFICATION_TYPES;
    } catch {
        return DEFAULT_NOTIFICATION_TYPES;
    }
}

const DEFAULTS = {
    displayLanguage: "zh-CN",
    syncIntervalMinutes: 60,
    httpProxy: null as string | null,
    jellyfinUrl: null as string | null,
    jellyfinApiKey: null as string | null,
    jellyfinAutoDeleteLibraryIds: null as string[] | null,
    jellyfinAutoDeleteUserId: null as string | null,
    jellyfinAutoDeleteEnabled: false,
    notificationEventTypes: DEFAULT_NOTIFICATION_TYPES as NotificationEventType[],
};

// P2-T11: declarative validation replaces the inline regex/integer checks.
const updateSettingsSchema = z.object({
    displayLanguage: z.string().min(1).max(32).optional(),
    syncIntervalMinutes: z.number().int().min(1).max(10080).optional(),
    httpProxy: z
        .union([
            z.string().regex(/^https?:\/\//i, "httpProxy must be a valid http:// or https:// URL"),
            z.literal(""),
            z.null(),
        ])
        .optional(),
    jellyfinUrl: z
        .union([
            z
                .string()
                .regex(/^https?:\/\//i, "jellyfinUrl must be a valid http:// or https:// URL"),
            z.literal(""),
            z.null(),
        ])
        .optional(),
    jellyfinApiKey: z.union([z.string(), z.null()]).optional(),
    jellyfinAutoDeleteLibraryIds: z.union([z.array(z.string()), z.null()]).optional(),
    jellyfinAutoDeleteUserId: z
        .union([
            z
                .string()
                .refine(
                    (value) => !value.trim() || normalizeJellyfinDeleteUserId(value) !== null,
                    "Jellyfin deletion user must be a stable GUID",
                )
                .transform((value) => normalizeJellyfinDeleteUserId(value)),
            z.null(),
        ])
        .optional(),
    jellyfinAutoDeleteBindingRevision: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .nullable()
        .optional(),
    jellyfinAutoDeleteEnabled: z.boolean().optional(),
    notificationEventTypes: z
        .union([z.array(z.enum(NOTIFICATION_EVENT_TYPES)), z.null()])
        .optional(),
});

// GET /api/settings
settingsRoutes.get("/", async (c) => {
    const userId = c.get("userId");
    const db = getDb();

    // Full settings require the current Jellyfin columns. Keep the legacy basic
    // read fallback, but expose binding availability rather than guessing an account.
    type SettingsRow = {
        displayLanguage: string;
        syncIntervalMinutes: number;
        httpProxy: string | null;
        jellyfinUrl?: string | null;
        jellyfinApiKey?: string | null;
        jellyfinAutoDeleteLibraryIds?: string | null;
        jellyfinAutoDeleteUserId?: string | null;
        jellyfinAutoDeleteEnabled?: boolean;
        notificationEventTypes?: string | null;
    };
    let row: SettingsRow | undefined;
    let bindingAvailable = false;
    try {
        const [r] = await db.select().from(userSettings).where(eq(userSettings.userId, userId));
        row = r;
        bindingAvailable = true;
    } catch {
        // Migration 0011 not yet applied — query only the original columns.
        const [r] = await db
            .select({
                displayLanguage: userSettings.displayLanguage,
                syncIntervalMinutes: userSettings.syncIntervalMinutes,
                httpProxy: userSettings.httpProxy,
            })
            .from(userSettings)
            .where(eq(userSettings.userId, userId));
        row = r;
    }

    const autoDeleteRaw = row?.jellyfinAutoDeleteLibraryIds ?? null;
    let jellyfinAutoDeleteLibraryIds: string[] | null = DEFAULTS.jellyfinAutoDeleteLibraryIds;
    if (autoDeleteRaw) {
        try {
            jellyfinAutoDeleteLibraryIds = JSON.parse(autoDeleteRaw) as string[];
        } catch {
            jellyfinAutoDeleteLibraryIds = [];
        }
    }

    return c.json({
        data: {
            userId,
            displayLanguage: row?.displayLanguage ?? DEFAULTS.displayLanguage,
            syncIntervalMinutes: row?.syncIntervalMinutes ?? DEFAULTS.syncIntervalMinutes,
            httpProxy: row?.httpProxy ?? DEFAULTS.httpProxy,
            jellyfinUrl: row?.jellyfinUrl ?? DEFAULTS.jellyfinUrl,
            jellyfinApiKey: row?.jellyfinApiKey ? "***" : null,
            jellyfinAutoDeleteLibraryIds,
            jellyfinAutoDeleteUserId: normalizeJellyfinDeleteUserId(row?.jellyfinAutoDeleteUserId),
            jellyfinAutoDeleteBindingAvailable: bindingAvailable,
            jellyfinAutoDeleteBindingRevision:
                bindingAvailable && row?.jellyfinUrl && row.jellyfinApiKey
                    ? jellyfinDeleteBindingRevision(
                          userId,
                          row.jellyfinUrl,
                          row.jellyfinApiKey,
                          row.jellyfinAutoDeleteUserId,
                          row.jellyfinAutoDeleteEnabled,
                          row.jellyfinAutoDeleteLibraryIds,
                          resolveApiSecret(),
                      )
                    : null,
            jellyfinAutoDeleteEnabled:
                row?.jellyfinAutoDeleteEnabled ?? DEFAULTS.jellyfinAutoDeleteEnabled,
            notificationEventTypes: parseNotificationEventTypes(row?.notificationEventTypes),
        },
    });
});

// PUT /api/settings
settingsRoutes.put("/", async (c) => {
    const userId = c.get("userId");

    const parsed = await validateBody(c, updateSettingsSchema);
    if (parsed instanceof Response) return parsed;
    const {
        displayLanguage,
        syncIntervalMinutes,
        httpProxy,
        jellyfinUrl,
        jellyfinApiKey,
        jellyfinAutoDeleteLibraryIds,
        jellyfinAutoDeleteUserId,
        jellyfinAutoDeleteBindingRevision,
        jellyfinAutoDeleteEnabled,
        notificationEventTypes,
    } = parsed.data;

    const db = getDb();

    // Only generic settings may use the legacy fallback. Jellyfin changes need
    // the complete account/connection snapshot and are rejected if it is unavailable.
    type ExistingRow = {
        displayLanguage: string;
        syncIntervalMinutes: number;
        httpProxy: string | null;
        jellyfinUrl?: string | null;
        jellyfinApiKey?: string | null;
        jellyfinAutoDeleteLibraryIds?: string | null;
        jellyfinAutoDeleteUserId?: string | null;
        jellyfinAutoDeleteEnabled?: boolean;
        notificationEventTypes?: string | null;
    };
    let existing: ExistingRow | undefined;
    let jellyfinMigrated = true;
    try {
        const [r] = await db
            .select({
                displayLanguage: userSettings.displayLanguage,
                syncIntervalMinutes: userSettings.syncIntervalMinutes,
                httpProxy: userSettings.httpProxy,
                jellyfinUrl: userSettings.jellyfinUrl,
                jellyfinApiKey: userSettings.jellyfinApiKey,
                jellyfinAutoDeleteLibraryIds: userSettings.jellyfinAutoDeleteLibraryIds,
                jellyfinAutoDeleteUserId: userSettings.jellyfinAutoDeleteUserId,
                jellyfinAutoDeleteEnabled: userSettings.jellyfinAutoDeleteEnabled,
                notificationEventTypes: userSettings.notificationEventTypes,
            })
            .from(userSettings)
            .where(eq(userSettings.userId, userId));
        existing = r;
    } catch {
        jellyfinMigrated = false;
        const [r] = await db
            .select({
                displayLanguage: userSettings.displayLanguage,
                syncIntervalMinutes: userSettings.syncIntervalMinutes,
                httpProxy: userSettings.httpProxy,
            })
            .from(userSettings)
            .where(eq(userSettings.userId, userId));
        existing = r;
    }

    if (
        !jellyfinMigrated &&
        [
            jellyfinUrl,
            jellyfinApiKey,
            jellyfinAutoDeleteLibraryIds,
            jellyfinAutoDeleteUserId,
            jellyfinAutoDeleteEnabled,
        ].some((value) => value !== undefined)
    ) {
        return c.json({ error: "Jellyfin settings unavailable; no changes saved" }, 503);
    }

    const previousInterval = existing?.syncIntervalMinutes ?? DEFAULTS.syncIntervalMinutes;

    let existingAutoDeleteIds: string[] | null = DEFAULTS.jellyfinAutoDeleteLibraryIds;
    if (existing?.jellyfinAutoDeleteLibraryIds) {
        try {
            existingAutoDeleteIds = JSON.parse(existing.jellyfinAutoDeleteLibraryIds) as string[];
        } catch {
            existingAutoDeleteIds = [];
        }
    }

    const newAutoDeleteIds =
        jellyfinAutoDeleteLibraryIds !== undefined
            ? jellyfinAutoDeleteLibraryIds
            : existingAutoDeleteIds;

    const existingNotifTypes = parseNotificationEventTypes(existing?.notificationEventTypes);
    const newNotifTypes =
        notificationEventTypes !== undefined ? notificationEventTypes : existingNotifTypes;

    const baseValues = {
        userId,
        displayLanguage: displayLanguage ?? existing?.displayLanguage ?? DEFAULTS.displayLanguage,
        syncIntervalMinutes:
            syncIntervalMinutes ?? existing?.syncIntervalMinutes ?? DEFAULTS.syncIntervalMinutes,
        httpProxy:
            httpProxy !== undefined
                ? httpProxy || null
                : (existing?.httpProxy ?? DEFAULTS.httpProxy),
        updatedAt: new Date(),
    };

    if (jellyfinMigrated) {
        const nextUrl =
            jellyfinUrl !== undefined ? jellyfinUrl || null : (existing?.jellyfinUrl ?? null);
        const nextKey = resolveIncomingApiKey(jellyfinApiKey, existing?.jellyfinApiKey ?? null);
        const keyReplaced = jellyfinApiKey !== undefined && jellyfinApiKey !== "***";
        const connectionChanged = nextUrl !== (existing?.jellyfinUrl ?? null) || keyReplaced;
        const selectedUser =
            jellyfinAutoDeleteUserId !== undefined
                ? jellyfinAutoDeleteUserId
                : normalizeJellyfinDeleteUserId(existing?.jellyfinAutoDeleteUserId);
        // Connection replacement invalidates prior account evidence. Save the
        // connection first, then explicitly select a user from that server.
        const nextUserId = connectionChanged || !nextUrl || !nextKey ? null : selectedUser;
        if (
            nextUserId &&
            (jellyfinAutoDeleteUserId !== undefined ||
                jellyfinAutoDeleteLibraryIds !== undefined ||
                jellyfinAutoDeleteEnabled === true)
        ) {
            const revision = jellyfinDeleteBindingRevision(
                userId,
                existing?.jellyfinUrl,
                existing?.jellyfinApiKey,
                existing?.jellyfinAutoDeleteUserId,
                existing?.jellyfinAutoDeleteEnabled,
                existing?.jellyfinAutoDeleteLibraryIds,
                resolveApiSecret(),
            );
            if (!revision || jellyfinAutoDeleteBindingRevision !== revision) {
                return c.json(
                    { error: "Jellyfin connection or binding changed; reload users before saving" },
                    409,
                );
            }
            // The bound account must exist on the configured server: the UI
            // selects from that server's list, and a stale or garbage GUID
            // would otherwise bind silently (deletion stays gated downstream,
            // but the binding would point at nothing). nextUserId being set
            // implies a usable connection; guard explicitly for the type.
            const verifyCfg =
                nextUrl && nextKey
                    ? { url: nextUrl, apiKey: decryptToken(nextKey, resolveApiSecret()) }
                    : null;
            if (!verifyCfg) {
                return c.json(
                    { error: "Bound Jellyfin user not found on the configured server" },
                    400,
                );
            }
            try {
                const res = await jellyfinFetch(verifyCfg, `/Users/${nextUserId}`);
                if (!res.ok) {
                    return c.json(
                        { error: "Bound Jellyfin user not found on the configured server" },
                        400,
                    );
                }
            } catch {
                return c.json(
                    { error: "Jellyfin server unreachable; reload users before saving" },
                    502,
                );
            }
        }
        const bindingChanged =
            nextUserId !== normalizeJellyfinDeleteUserId(existing?.jellyfinAutoDeleteUserId);
        const requestedEnabled =
            jellyfinAutoDeleteEnabled ??
            (bindingChanged
                ? false
                : (existing?.jellyfinAutoDeleteEnabled ?? DEFAULTS.jellyfinAutoDeleteEnabled));
        const newValues = {
            ...baseValues,
            jellyfinUrl: nextUrl,
            jellyfinApiKey: nextKey,
            jellyfinAutoDeleteLibraryIds: newAutoDeleteIds
                ? JSON.stringify(newAutoDeleteIds)
                : null,
            jellyfinAutoDeleteUserId: nextUserId,
            jellyfinAutoDeleteEnabled: Boolean(nextUserId && requestedEnabled),
            notificationEventTypes: newNotifTypes ? JSON.stringify(newNotifTypes) : null,
        };
        const statement = db.insert(userSettings).values(newValues);
        const saved = existing
            ? await statement
                  .onConflictDoUpdate({
                      target: [userSettings.userId],
                      set: {
                          displayLanguage: newValues.displayLanguage,
                          syncIntervalMinutes: newValues.syncIntervalMinutes,
                          httpProxy: newValues.httpProxy,
                          jellyfinUrl: newValues.jellyfinUrl,
                          jellyfinApiKey: newValues.jellyfinApiKey,
                          jellyfinAutoDeleteLibraryIds: newValues.jellyfinAutoDeleteLibraryIds,
                          jellyfinAutoDeleteUserId: newValues.jellyfinAutoDeleteUserId,
                          jellyfinAutoDeleteEnabled: newValues.jellyfinAutoDeleteEnabled,
                          notificationEventTypes: newValues.notificationEventTypes,
                          updatedAt: newValues.updatedAt,
                      },
                      // A concurrent account/connection change must not be overwritten
                      // by this request's stale snapshot, including a generic settings save.
                      setWhere: and(
                          existing.jellyfinUrl == null
                              ? isNull(userSettings.jellyfinUrl)
                              : eq(userSettings.jellyfinUrl, existing.jellyfinUrl),
                          existing.jellyfinApiKey == null
                              ? isNull(userSettings.jellyfinApiKey)
                              : eq(userSettings.jellyfinApiKey, existing.jellyfinApiKey),
                          existing.jellyfinAutoDeleteLibraryIds == null
                              ? isNull(userSettings.jellyfinAutoDeleteLibraryIds)
                              : eq(
                                    userSettings.jellyfinAutoDeleteLibraryIds,
                                    existing.jellyfinAutoDeleteLibraryIds,
                                ),
                          existing.jellyfinAutoDeleteUserId == null
                              ? isNull(userSettings.jellyfinAutoDeleteUserId)
                              : eq(
                                    userSettings.jellyfinAutoDeleteUserId,
                                    existing.jellyfinAutoDeleteUserId,
                                ),
                          eq(
                              userSettings.jellyfinAutoDeleteEnabled,
                              existing.jellyfinAutoDeleteEnabled ?? false,
                          ),
                      ),
                  })
                  .returning({ userId: userSettings.userId })
            : await statement.onConflictDoNothing().returning({ userId: userSettings.userId });
        if (saved.length !== 1)
            return c.json({ error: "Settings changed; reload before saving" }, 409);
        if (
            syncIntervalMinutes !== undefined &&
            newValues.syncIntervalMinutes !== previousInterval
        ) {
            await registerUserSyncJob(userId);
        }
        return c.json({
            data: {
                ...newValues,
                jellyfinAutoDeleteBindingAvailable: true,
                jellyfinAutoDeleteBindingRevision:
                    newValues.jellyfinUrl && newValues.jellyfinApiKey
                        ? jellyfinDeleteBindingRevision(
                              userId,
                              newValues.jellyfinUrl,
                              newValues.jellyfinApiKey,
                              newValues.jellyfinAutoDeleteUserId,
                              newValues.jellyfinAutoDeleteEnabled,
                              newValues.jellyfinAutoDeleteLibraryIds,
                              resolveApiSecret(),
                          )
                        : null,
                jellyfinApiKey: newValues.jellyfinApiKey ? "***" : null,
                jellyfinAutoDeleteLibraryIds: newAutoDeleteIds,
                notificationEventTypes: newNotifTypes ?? DEFAULTS.notificationEventTypes,
            },
        });
    } else {
        // The full Drizzle table emits every insert column, including unmigrated
        // Jellyfin columns. Keep the legacy fallback's write list explicit.
        await db.execute(sql`
            insert into "user_settings"
                ("user_id", "display_language", "sync_interval_minutes", "http_proxy", "updated_at")
            values (${baseValues.userId}, ${baseValues.displayLanguage},
                    ${baseValues.syncIntervalMinutes}, ${baseValues.httpProxy},
                    ${baseValues.updatedAt.toISOString()})
            on conflict ("user_id") do update set
                "display_language" = excluded."display_language",
                "sync_interval_minutes" = excluded."sync_interval_minutes",
                "http_proxy" = excluded."http_proxy",
                "updated_at" = excluded."updated_at"
        `);
        if (
            syncIntervalMinutes !== undefined &&
            baseValues.syncIntervalMinutes !== previousInterval
        ) {
            await registerUserSyncJob(userId);
        }
        return c.json({
            data: {
                ...baseValues,
                jellyfinUrl: DEFAULTS.jellyfinUrl,
                jellyfinApiKey: DEFAULTS.jellyfinApiKey,
                jellyfinAutoDeleteLibraryIds: DEFAULTS.jellyfinAutoDeleteLibraryIds,
                jellyfinAutoDeleteUserId: DEFAULTS.jellyfinAutoDeleteUserId,
                jellyfinAutoDeleteBindingAvailable: false,
                jellyfinAutoDeleteBindingRevision: null,
                jellyfinAutoDeleteEnabled: DEFAULTS.jellyfinAutoDeleteEnabled,
                notificationEventTypes: DEFAULTS.notificationEventTypes,
            },
        });
    }
});
