import { randomBytes } from "crypto";
import { Hono } from "hono";
import type { Context } from "hono";
import { setCookie, getCookie } from "hono/cookie";
import { getDb, users, syncState } from "@trakt-dashboard/db";
import { eq } from "drizzle-orm";
import { signToken, verifyToken } from "../middleware/auth.js";
import { triggerFullSync } from "../services/sync.js";
import { registerUserSyncJob, registerUserJellyfinCollectionJob } from "../jobs/scheduler.js";
import { apiError } from "../lib/response.js";
import { encryptToken } from "../lib/encrypt.js";
import { resolveApiSecret } from "../lib/secret.js";
import { hashPassword, verifyPassword } from "../lib/password.js";

export const authRoutes = new Hono();

// PKCE deployments adopt credentials through a separate, no-sync path. The
// existing application authorization routes save credentials and start sync.
for (const path of ["/trakt", "/callback", "/trakt/device", "/trakt/device/poll"]) {
    authRoutes.use(path, async (c, next) => {
        if (process.env.TRAKT_AUTH_MODE === "pkce") {
            return apiError(c, 409, "In-app Trakt authorization is disabled in PKCE mode");
        }
        await next();
    });
}

const SESSION_COOKIE_OPTIONS = {
    httpOnly: true,
    sameSite: "Lax" as const,
    maxAge: 60 * 60 * 24 * 30,
    path: "/",
};

function isSecureRequest(c: Context): boolean {
    return (c.req.header("X-Forwarded-Proto") || new URL(c.req.url).protocol) === "https";
}

function setSessionCookie(c: Context, token: string) {
    setCookie(c, "session", token, { ...SESSION_COOKIE_OPTIONS, secure: isSecureRequest(c) });
}

function normalizeUsername(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const username = value.trim().toLowerCase();
    return username.length >= 3 && username.length <= 64 && !/\s/.test(username) ? username : null;
}

type TraktDeviceAuthorization = {
    device_code: string;
    user_code: string;
    verification_url: string;
    expires_in: number;
    interval: number;
};

const deviceAuthorizations = new Map<number, TraktDeviceAuthorization>();

async function getSessionUserId(c: Context): Promise<number | null> {
    const token = getCookie(c, "session") || c.req.header("Authorization")?.replace("Bearer ", "");
    return token ? verifyToken(token) : null;
}

async function saveTraktTokens(
    userId: number,
    tokens: { access_token: string; refresh_token: string; expires_in: number },
    username: string | null,
) {
    const db = getDb();
    const secret = resolveApiSecret();
    await db
        .update(users)
        .set({
            traktAccessToken: encryptToken(tokens.access_token, secret),
            traktRefreshToken: encryptToken(tokens.refresh_token, secret),
            tokenExpiresAt: new Date(Date.now() + tokens.expires_in * 1000),
            traktUsername: username,
            updatedAt: new Date(),
        })
        .where(eq(users.id, userId));
    await db.insert(syncState).values({ userId }).onConflictDoNothing();
    await registerUserSyncJob(userId);
    await registerUserJellyfinCollectionJob(userId);
    triggerFullSync(userId).catch(console.error);
}

async function getTraktUsername(accessToken: string, clientId: string): Promise<string | null> {
    const profileRes = await fetch("https://api.trakt.tv/users/me", {
        headers: {
            Authorization: `Bearer ${accessToken}`,
            "trakt-api-version": "2",
            "trakt-api-key": clientId,
        },
    });
    if (!profileRes.ok) return null;
    return ((await profileRes.json()) as { username: string }).username;
}

async function readCredentials(c: Context) {
    const body = await c.req.json().catch(() => null);
    const username = normalizeUsername(body?.username);
    const password = typeof body?.password === "string" ? body.password : null;
    if (!username || !password || password.length < 8 || password.length > 128) return null;
    return { username, password };
}

// POST /auth/local/register — create a local account and start a session
authRoutes.post("/local/register", async (c) => {
    const credentials = await readCredentials(c);
    if (!credentials) return apiError(c, 400, "Username and password are invalid");

    const db = getDb();
    const [existing] = await db
        .select({
            id: users.id,
            localUsername: users.localUsername,
            localPasswordHash: users.localPasswordHash,
        })
        .from(users)
        .limit(1);
    if (existing?.localUsername || existing?.localPasswordHash) {
        return apiError(c, 409, "A local account already exists");
    }

    const localPasswordHash = await hashPassword(credentials.password);
    let userId: number;
    if (existing) {
        await db
            .update(users)
            .set({ localUsername: credentials.username, localPasswordHash, updatedAt: new Date() })
            .where(eq(users.id, existing.id));
        userId = existing.id;
    } else {
        const [newUser] = await db
            .insert(users)
            .values({ localUsername: credentials.username, localPasswordHash })
            .returning({ id: users.id });
        userId = newUser.id;
        await db.insert(syncState).values({ userId }).onConflictDoNothing();
    }

    await registerUserJellyfinCollectionJob(userId);
    const token = await signToken(userId);
    setSessionCookie(c, token);
    return c.json({ ok: true, userId, localUsername: credentials.username });
});

// POST /auth/local/login — authenticate with the local account
authRoutes.post("/local/login", async (c) => {
    const credentials = await readCredentials(c);
    if (!credentials) return apiError(c, 400, "Username and password are invalid");

    const db = getDb();
    const [user] = await db
        .select({
            id: users.id,
            localUsername: users.localUsername,
            localPasswordHash: users.localPasswordHash,
            traktUsername: users.traktUsername,
        })
        .from(users)
        .where(eq(users.localUsername, credentials.username));
    if (
        !user?.localPasswordHash ||
        !(await verifyPassword(credentials.password, user.localPasswordHash))
    ) {
        return apiError(c, 401, "Invalid username or password");
    }

    const token = await signToken(user.id);
    setSessionCookie(c, token);
    return c.json({
        ok: true,
        token,
        user: {
            id: user.id,
            localUsername: user.localUsername,
            traktUsername: user.traktUsername,
        },
    });
});

// POST /auth/trakt/device — start a Device Code authorization for the signed-in dashboard user.
authRoutes.post("/trakt/device", async (c) => {
    if (process.env.TRAKT_AUTH_MODE !== "device") {
        return apiError(c, 409, "Trakt device authorization is not enabled");
    }
    const userId = await getSessionUserId(c);
    if (!userId) return apiError(c, 401, "Unauthorized");

    const clientId = process.env.TRAKT_CLIENT_ID!;
    const response = await fetch("https://api.trakt.tv/oauth/device/code", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "trakt-api-version": "2",
            "trakt-api-key": clientId,
        },
        body: JSON.stringify({ client_id: clientId }),
    });
    if (!response.ok) return apiError(c, 502, "Could not start Trakt device authorization");

    const auth = (await response.json()) as TraktDeviceAuthorization;
    deviceAuthorizations.set(userId, auth);
    return c.json({
        userCode: auth.user_code,
        verificationUrl: auth.verification_url,
        expiresIn: auth.expires_in,
        interval: auth.interval,
    });
});

// POST /auth/trakt/device/poll — finalize an approved Device Code authorization.
authRoutes.post("/trakt/device/poll", async (c) => {
    if (process.env.TRAKT_AUTH_MODE !== "device") {
        return apiError(c, 409, "Trakt device authorization is not enabled");
    }
    const userId = await getSessionUserId(c);
    if (!userId) return apiError(c, 401, "Unauthorized");
    const auth = deviceAuthorizations.get(userId);
    if (!auth) return apiError(c, 404, "Start device authorization first");

    const response = await fetch("https://api.trakt.tv/oauth/device/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            code: auth.device_code,
            client_id: process.env.TRAKT_CLIENT_ID,
            client_secret: process.env.TRAKT_CLIENT_SECRET,
        }),
    });
    if (response.status === 400 || response.status === 404) {
        return c.json({ status: "pending" });
    }
    if (!response.ok) return apiError(c, 502, "Trakt device authorization failed");

    const tokens = (await response.json()) as {
        access_token: string;
        refresh_token: string;
        expires_in: number;
    };
    const username = await getTraktUsername(tokens.access_token, process.env.TRAKT_CLIENT_ID!);
    await saveTraktTokens(userId, tokens, username);
    deviceAuthorizations.delete(userId);
    return c.json({ status: "authorized", traktUsername: username });
});

// GET /auth/trakt — start OAuth
authRoutes.get("/trakt", (c) => {
    const clientId = process.env.TRAKT_CLIENT_ID!;
    const redirectUri = process.env.TRAKT_REDIRECT_URI!;
    const state = randomBytes(16).toString("hex");
    setCookie(c, "oauth_state", state, {
        httpOnly: true,
        secure: isSecureRequest(c),
        sameSite: "Lax",
        maxAge: 600,
        path: "/",
    });
    const url = `https://trakt.tv/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}`;
    return c.redirect(url);
});

// GET /auth/callback — handle OAuth callback
authRoutes.get("/callback", async (c) => {
    const code = c.req.query("code");
    if (!code) return apiError(c, 400, "Missing code");

    const receivedState = c.req.query("state");
    const storedState = getCookie(c, "oauth_state");
    if (!receivedState || !storedState || receivedState !== storedState) {
        return apiError(c, 400, "Invalid state parameter");
    }
    setCookie(c, "oauth_state", "", { maxAge: 0, path: "/" });

    const clientId = process.env.TRAKT_CLIENT_ID!;
    const clientSecret = process.env.TRAKT_CLIENT_SECRET!;
    const redirectUri = process.env.TRAKT_REDIRECT_URI!;

    // Exchange code for tokens
    const tokenRes = await fetch("https://api.trakt.tv/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            code,
            client_id: clientId,
            client_secret: clientSecret,
            redirect_uri: redirectUri,
            grant_type: "authorization_code",
        }),
    });

    if (!tokenRes.ok) {
        return apiError(c, 400, "Token exchange failed");
    }

    const tokens = (await tokenRes.json()) as {
        access_token: string;
        refresh_token: string;
        expires_in: number;
    };

    // Fetch Trakt profile
    const profileRes = await fetch("https://api.trakt.tv/users/me", {
        headers: {
            Authorization: `Bearer ${tokens.access_token}`,
            "trakt-api-version": "2",
            "trakt-api-key": clientId,
        },
    });
    const profile = profileRes.ok ? ((await profileRes.json()) as { username: string }) : null;

    const db = getDb();
    const expiresAt = new Date(Date.now() + tokens.expires_in * 1000);

    // Upsert user (single-user app, always id=1 for simplicity)
    const existing = await db.select().from(users).limit(1);

    let userId: number;
    if (existing.length > 0) {
        const secret = resolveApiSecret();
        await db
            .update(users)
            .set({
                traktAccessToken: encryptToken(tokens.access_token, secret),
                traktRefreshToken: encryptToken(tokens.refresh_token, secret),
                tokenExpiresAt: expiresAt,
                traktUsername: profile?.username || null,
                updatedAt: new Date(),
            })
            .where(eq(users.id, existing[0].id));
        userId = existing[0].id;

        // Ensure syncState exists for existing users (may be missing on first run)
        await db.insert(syncState).values({ userId }).onConflictDoNothing();
        // Re-register repeat jobs in case they were lost after restart
        await registerUserSyncJob(userId);
        await registerUserJellyfinCollectionJob(userId);
    } else {
        const secret = resolveApiSecret();
        const [newUser] = await db
            .insert(users)
            .values({
                traktAccessToken: encryptToken(tokens.access_token, secret),
                traktRefreshToken: encryptToken(tokens.refresh_token, secret),
                tokenExpiresAt: expiresAt,
                traktUsername: profile?.username || null,
            })
            .returning();
        userId = newUser.id;

        // Init sync state
        await db.insert(syncState).values({ userId }).onConflictDoNothing();

        // Register independent scheduled jobs for the new user
        await registerUserSyncJob(userId);
        await registerUserJellyfinCollectionJob(userId);
    }

    const session = await signToken(userId);
    const frontendUrl = process.env.FRONTEND_URL || "http://localhost:5173";

    setCookie(c, "session", session, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "Lax",
        maxAge: 60 * 60 * 24 * 30,
        path: "/",
    });

    // Kick off full sync in background
    triggerFullSync(userId).catch(console.error);

    return c.redirect(`${frontendUrl}?auth=success`);
});

// GET /auth/me — current auth status
authRoutes.get("/me", async (c) => {
    const cookieToken = getCookie(c, "session");
    const authHeader = c.req.header("Authorization");
    const token = authHeader?.replace("Bearer ", "") || cookieToken;

    if (!token) return c.json({ authenticated: false, user: null });

    const userId = await verifyToken(token);
    if (!userId) return c.json({ authenticated: false, user: null });

    const db = getDb();
    const [user] = await db
        .select({
            id: users.id,
            localUsername: users.localUsername,
            traktUsername: users.traktUsername,
        })
        .from(users)
        .where(eq(users.id, userId));

    return c.json({ authenticated: !!user, user: user || null });
});

// POST /auth/logout
authRoutes.post("/logout", (c) => {
    setCookie(c, "session", "", { maxAge: 0, path: "/" });
    return c.json({ ok: true });
});
