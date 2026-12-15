import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import type * as DbModule from "@trakt-dashboard/db";
import { traktRefreshAttempts, users } from "@trakt-dashboard/db";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { startTemporaryPostgres } from "./temporary-postgres.js";
import { getTraktClient } from "../src/services/trakt.js";
import { recordTraktEpisodeProgress } from "../src/services/sync-history.js";

const refreshTest = vi.hoisted(() => ({
    getDb: vi.fn(),
    redis: { set: vi.fn(), eval: vi.fn() },
}));
vi.mock("@trakt-dashboard/db", async (importOriginal) => ({
    ...(await importOriginal<typeof DbModule>()),
    getDb: refreshTest.getDb,
}));
vi.mock("../src/jobs/scheduler.js", () => ({ getRedis: () => refreshTest.redis }));

let cluster: ReturnType<typeof startTemporaryPostgres>;
let client: Sql;
const migrationsFolder = fileURLToPath(new URL("../../../packages/db/drizzle/", import.meta.url));
const journal = JSON.parse(readFileSync(`${migrationsFolder}/meta/_journal.json`, "utf8")) as {
    version: string;
    dialect: string;
    entries: Array<{
        idx: number;
        tag: string;
        when: number;
        version: string;
        breakpoints: boolean;
    }>;
};

function migrationFixture(lastTag?: string, injectFailure = false) {
    const last = lastTag
        ? journal.entries.findIndex((entry) => entry.tag === lastTag)
        : journal.entries.length - 1;
    expect(last).toBeGreaterThanOrEqual(0);
    const entries = journal.entries.slice(0, last + 1);
    const folder = mkdtempSync(join(cluster.root, "migrations-"));
    mkdirSync(join(folder, "meta"));
    for (const entry of entries)
        copyFileSync(join(migrationsFolder, `${entry.tag}.sql`), join(folder, `${entry.tag}.sql`));
    if (injectFailure) {
        const previous = entries[entries.length - 1];
        entries.push({
            ...previous,
            idx: previous.idx + 1,
            when: previous.when + 1,
            tag: "td040_injected_failure",
        });
        writeFileSync(
            join(folder, "td040_injected_failure.sql"),
            "CREATE TABLE td040_rollback_probe (id integer);\n--> statement-breakpoint\nSELECT 1 / 0;\n",
        );
    }
    writeFileSync(join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
    return folder;
}

beforeAll(() => {
    cluster = startTemporaryPostgres();
    for (const name of Object.keys(process.env))
        if (name.startsWith("PG")) vi.stubEnv(name, undefined);
    vi.stubEnv("PGHOST", cluster.socket);
    vi.stubEnv("PGPORT", "55439");
    vi.stubEnv("PGUSER", "rss_test");
    vi.stubEnv("PGPASSFILE", `${cluster.root}/no-credentials`);
    vi.stubEnv("DATABASE_URL", cluster.url);
    client = postgres(cluster.url, { max: 1, connect_timeout: 2 });
    expect(client.options.path).toBe(`${cluster.socket}/.s.PGSQL.55439`);
    expect(client.options.user).toBe("rss_test");
});

beforeEach(async () => {
    // This client can only reach the fresh Unix-socket cluster created above.
    await client`drop schema if exists public cascade`;
    await client`drop schema if exists drizzle cascade`;
    await client`create schema public`;
});

afterAll(async () => {
    try {
        await client?.end({ timeout: 1 });
    } finally {
        try {
            cluster?.stop();
            if (cluster) expect(existsSync(cluster.root)).toBe(false);
        } finally {
            vi.unstubAllEnvs();
        }
    }
});

async function catalog() {
    return {
        columns: await client`
            select table_name, column_name, data_type, is_nullable, column_default
            from information_schema.columns where table_schema = 'public'
            order by table_name, ordinal_position
        `,
        indexes: await client`
            select tablename, indexname, indexdef from pg_indexes
            where schemaname = 'public' order by tablename, indexname
        `,
        journal: await client`
            select hash, created_at from drizzle.__drizzle_migrations order by id
        `,
    };
}

it("applies the complete candidate migration chain and replays startup DDL without drift", async () => {
    const [fresh] = await client`
        select count(*)::int as count from information_schema.tables where table_schema = 'public'
    `;
    expect(fresh.count).toBe(0);

    // Same migrator/folder as migrate.ts, without importing load-env or an application entrypoint.
    await migrate(drizzle(client), { migrationsFolder });
    const beforeStartup = await catalog();
    expect(beforeStartup.journal.map((row) => Number(row.created_at))).toEqual(
        journal.entries.map((entry) => entry.when),
    );
    expect(new Set(journal.entries.map((entry) => entry.idx)).size).toBe(journal.entries.length);
    expect(new Set(journal.entries.map((entry) => entry.tag)).size).toBe(journal.entries.length);

    // Only the DB package: no scheduler, Redis, token migration, HTTP listener or NAS client.
    const { runMigrations } = await import("@trakt-dashboard/db");
    await runMigrations();
    const first = await catalog();
    expect(first.journal).toEqual(beforeStartup.journal);
    expect(first.columns).toEqual(
        expect.arrayContaining([
            expect.objectContaining({ table_name: "rss_connections", column_name: "revision" }),
            expect.objectContaining({ table_name: "rss_pause_actions", column_name: "id" }),
        ]),
    );
    await runMigrations();
    expect(await catalog()).toEqual(first);
    const [active] = await client`
        select count(*)::int as count from pg_stat_activity
        where usename = 'rss_test' and datname = current_database()
    `;
    expect(active.count).toBe(1);
});

it("upgrades a pre-RSS database without changing existing synthetic users", async () => {
    await migrate(drizzle(client), { migrationsFolder: migrationFixture("0019_local_auth") });
    await client`insert into users (local_username) values ('td040-legacy-user')`;
    const users = await client`select * from users order by id`;
    const legacyJournal = (await catalog()).journal;
    const [legacy] = await client`select to_regclass('public.rss_connections') as relation`;
    expect(legacy.relation).toBeNull();

    await migrate(drizzle(client), { migrationsFolder });
    const { runMigrations } = await import("@trakt-dashboard/db");
    await runMigrations();
    expect(await client`select * from users order by id`).toEqual(users);
    const upgraded = await catalog();
    expect(upgraded.journal).toHaveLength(journal.entries.length);
    expect(upgraded.journal.slice(0, legacyJournal.length)).toEqual(legacyJournal);
    const [empty] = await client`select count(*)::int as count from rss_connections`;
    expect(empty.count).toBe(0);
    await runMigrations();
    expect(await catalog()).toEqual(upgraded);
    expect(await client`select * from users order by id`).toEqual(users);
});

it("preserves legacy RSS configuration and uncertain actions while adding revision guards", async () => {
    await migrate(drizzle(client), {
        migrationsFolder: migrationFixture("0022_rss_pause_actions"),
    });
    const [user] = await client`
        insert into users (local_username) values ('td040-rss-user') returning id
    `;
    await client`
        insert into rss_connections (user_id, origin, read_token_cipher, session_cookie_cipher)
        values (${user.id}, 'https://nas.invalid', 'synthetic-opaque-read', 'synthetic-opaque-session')
    `;
    await client`
        insert into rss_pause_actions (
            user_id, operation_key, connection_namespace, connection_generation,
            remote_task_id, request_digest, claim_token, status, result_code, result_phase, finished_at
        ) values (
            ${user.id}, ${"a".repeat(64)}, ${"b".repeat(64)}, 1, 40, ${"c".repeat(64)},
            '00000000-0000-4000-8000-000000000040', 'uncertain', 'READBACK_FAILED', 'readback', now()
        )
    `;
    const connection = () => client`
        select user_id, origin, read_token_cipher, session_cookie_cipher, allow_create_disabled,
               updated_at from rss_connections order by user_id
    `;
    const savedConnection = await connection();
    const history = await client`select * from rss_pause_actions order by id`;

    await migrate(drizzle(client), { migrationsFolder });
    const { runMigrations } = await import("@trakt-dashboard/db");
    await runMigrations();
    expect(await connection()).toEqual(savedConnection);
    expect(await client`select * from rss_pause_actions order by id`).toEqual(history);
    const [initial] = await client`select revision from rss_connections where user_id = ${user.id}`;
    expect(initial.revision).toBe(0);
    await expect(
        client`update rss_connections set revision = -1 where user_id = ${user.id}`,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "rss_connections_revision_bounds" });
    await expect(client`
        insert into rss_pause_actions (
            user_id, operation_key, connection_namespace, connection_generation,
            remote_task_id, request_digest, claim_token, status, result_code, result_phase, finished_at
        ) select user_id, operation_key, connection_namespace, 2,
                 remote_task_id, request_digest, '00000000-0000-4000-8000-000000000041'::uuid,
                 status, result_code, result_phase, finished_at from rss_pause_actions
    `).rejects.toMatchObject({ code: "23505", constraint_name: "rss_pause_actions_user_key_idx" });
    await client`update rss_connections set revision = 7 where user_id = ${user.id}`;
    const upgraded = await catalog();
    await runMigrations();
    expect(await catalog()).toEqual(upgraded);
    expect(await connection()).toEqual(savedConnection);
    expect(await client`select * from rss_pause_actions order by id`).toEqual(history);
    const [replayed] =
        await client`select revision from rss_connections where user_id = ${user.id}`;
    expect(replayed.revision).toBe(7);
});

it("rolls back a failed pending migration batch and retries the valid candidate without data loss", async () => {
    await migrate(drizzle(client), { migrationsFolder: migrationFixture("0019_local_auth") });
    await client`insert into users (local_username) values ('td040-failure-survivor')`;
    const users = await client`select * from users order by id`;
    const before = await catalog();
    // Fault only in this cluster's private copy; never alter a tracked migration or journal.
    await expect(
        migrate(drizzle(client), { migrationsFolder: migrationFixture(undefined, true) }),
    ).rejects.toMatchObject({ cause: { code: "22012" } });
    expect(await catalog()).toEqual(before);
    expect(await client`select * from users order by id`).toEqual(users);
    const [failed] = await client`
        select to_regclass('public.td040_rollback_probe') as probe,
               to_regclass('public.rss_connections') as rss
    `;
    expect(failed.probe).toBeNull();
    expect(failed.rss).toBeNull();

    await migrate(drizzle(client), { migrationsFolder });
    const { runMigrations } = await import("@trakt-dashboard/db");
    await runMigrations();
    const repaired = await catalog();
    expect(repaired.journal).toHaveLength(journal.entries.length);
    expect(repaired.journal.slice(0, before.journal.length)).toEqual(before.journal);
    expect(await client`select * from users order by id`).toEqual(users);
    await runMigrations();
    expect(await catalog()).toEqual(repaired);
});

it("allows only one dispatch claim across independent database connections", async () => {
    await migrate(drizzle(client), { migrationsFolder });
    const peer = postgres(cluster.url, { max: 1, connect_timeout: 2 });
    const claim = async (conn: Sql, tokenFingerprint: string) =>
        drizzle(conn)
            .insert(traktRefreshAttempts)
            .values({ tokenFingerprint })
            .onConflictDoNothing({ target: traktRefreshAttempts.tokenFingerprint })
            .returning({ attemptedAt: traktRefreshAttempts.attemptedAt });
    try {
        const fingerprint = "a".repeat(64);
        const results = await Promise.all([claim(client, fingerprint), claim(peer, fingerprint)]);
        expect(results.map((rows) => rows.length).sort()).toEqual([0, 1]);
        await peer.end({ timeout: 1 });
        const reconnected = postgres(cluster.url, { max: 1, connect_timeout: 2 });
        try {
            expect(await claim(reconnected, fingerprint)).toEqual([]);
            expect(await claim(reconnected, "b".repeat(64))).toHaveLength(1);
        } finally {
            await reconnected.end({ timeout: 1 });
        }
    } finally {
        await peer.end({ timeout: 1 });
    }
});

it("never sends a refresh POST if 0025 encounters a same-named table without uniqueness", async () => {
    await migrate(drizzle(client), {
        migrationsFolder: migrationFixture("0024_jellyfin_delete_user_binding"),
    });
    await client`create table public.trakt_refresh_attempts (token_fingerprint text, attempted_at timestamptz default now() not null)`;
    await migrate(drizzle(client), { migrationsFolder });
    const db = drizzle(client);
    const [{ id }] = await db
        .insert(users)
        .values({
            traktAccessToken: "synthetic-expired-access",
            traktRefreshToken: "synthetic-unspent-refresh",
            tokenExpiresAt: new Date("2000-01-01T00:00:00Z"),
        })
        .returning({ id: users.id });
    refreshTest.getDb.mockReturnValue(db);
    refreshTest.redis.set.mockResolvedValue("OK");
    refreshTest.redis.eval.mockResolvedValue(1);
    const fetchMock = vi.fn(() => {
        throw new Error("unexpected outbound request");
    });
    vi.stubGlobal("fetch", fetchMock);
    const originalConfig = ["TRAKT_CLIENT_ID", "TRAKT_REDIRECT_URI", "TRAKT_AUTH_MODE"].map(
        (key) => [key, process.env[key]] as const,
    );
    try {
        vi.stubEnv("TRAKT_CLIENT_ID", "synthetic-client");
        vi.stubEnv("TRAKT_REDIRECT_URI", "http://localhost:3001/auth/callback");
        vi.stubEnv("TRAKT_AUTH_MODE", "pkce");
        const trakt = getTraktClient();
        for (let i = 0; i < 2; i++) {
            await expect(trakt.getWatchedMovies(id)).rejects.toThrow("dispatch record unconfirmed");
        }
        expect(fetchMock).not.toHaveBeenCalled();
        expect(await db.select().from(traktRefreshAttempts)).toEqual([]);
        expect(
            await db
                .select({ refresh: users.traktRefreshToken })
                .from(users)
                .where(eq(users.id, id)),
        ).toEqual([{ refresh: "synthetic-unspent-refresh" }]);
    } finally {
        vi.unstubAllGlobals();
        for (const [key, value] of originalConfig) vi.stubEnv(key, value);
    }
});

it("reads new credential times as UTC instants from the physical without-time-zone columns", async () => {
    const db = drizzle(client);
    await migrate(db, { migrationsFolder });
    const expiresAt = new Date("2030-02-03T04:05:06.789Z");
    const updatedAt = new Date("2030-01-28T01:02:03.456Z");
    await db.transaction(async (tx) => {
        await tx.execute(sql`set local time zone 'Asia/Shanghai'`);
        const [{ id }] = await tx
            .insert(users)
            .values({ tokenExpiresAt: expiresAt, updatedAt })
            .returning({ id: users.id });
        const [row] = await tx
            .select({ expiresAt: users.tokenExpiresAt, updatedAt: users.updatedAt })
            .from(users)
            .where(eq(users.id, id));
        expect(row).toEqual({ expiresAt, updatedAt });
        const physical = await tx.execute(sql`
            select token_expires_at::text as expiry, updated_at::text as updated
            from public.users where id = ${id}
        `);
        expect(physical).toEqual([
            { expiry: "2030-02-03 04:05:06.789", updated: "2030-01-28 01:02:03.456" },
        ]);
    });
});

it("deduplicates progress against an unbound viewing in the same millisecond", async () => {
    const db = drizzle(client);
    await migrate(db, { migrationsFolder });
    refreshTest.getDb.mockReturnValue(db);
    const [{ id: user }] = await db.insert(users).values({}).returning({ id: users.id });
    const [{ id: show }] =
        await client`insert into shows (tmdb_id, title) values (1, 'Fixture') returning id`;
    const [{ id: episode }] = await client`
        insert into episodes (show_id, season_number, episode_number) values (${show}, 1, 1) returning id
    `;
    await client`
        insert into watch_history (user_id, episode_id, watched_at, trakt_play_id)
        values (${user}, ${episode}, '2026-01-01T00:00:00.123456Z', null)
    `;
    await recordTraktEpisodeProgress(user, episode, new Date("2026-01-01T00:00:00.123Z"));
    expect(await client`select source from watch_history order by id`).toEqual([
        { source: "manual" },
    ]);
    await recordTraktEpisodeProgress(user, episode, new Date("2026-01-01T00:00:00.124Z"));
    expect(await client`select source from watch_history order by id`).toEqual([
        { source: "manual" },
        { source: "trakt" },
    ]);
});
