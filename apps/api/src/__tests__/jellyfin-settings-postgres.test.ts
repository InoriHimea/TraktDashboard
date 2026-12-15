import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Hono } from "hono";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { userSettings } from "@trakt-dashboard/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
    db: vi.fn(),
    schedule: vi.fn(),
    fetch: vi.fn(() => {
        throw new Error("External HTTP is forbidden in the private PG contract");
    }),
}));
vi.mock("@trakt-dashboard/db", async () => ({
    ...(await vi.importActual("@trakt-dashboard/db")),
    getDb: io.db,
}));
vi.mock("../jobs/scheduler.js", () => ({ registerUserSyncJob: io.schedule }));
vi.mock("../lib/secret.js", () => ({
    resolveApiSecret: () => "TD020_SYNTHETIC_APP_SECRET_NOT_A_REAL_CREDENTIAL",
}));
import { settingsRoutes } from "../routes/settings.js";

// The contract fixtures live outside the repository; this file is excluded from the default vitest run.
const ROOT = "/path/to/td020-pg-contract-evidence";
const SOCKET = "/private/tmp/td020pg-095b2116-2la17nyc/socket";
const SOCKET_FILE = `${SOCKET}/.s.PGSQL.55441`;
const SCHEMA = "td020_settings_contract";
const ROLE = "td020_test";
const DATABASE = "td020_contract";
const A = "11111111222233334444555555555555";
const B = "aaaaaaaa222233334444555555555555";
type Sql = ReturnType<typeof postgres>;
type Settings = {
    jellyfinAutoDeleteBindingAvailable: boolean;
    jellyfinAutoDeleteBindingRevision: string | null;
    jellyfinAutoDeleteUserId: string | null;
    jellyfinAutoDeleteEnabled: boolean;
};
type Waiter = { pid: number; started: string; application_name: string };
const clients: Sql[] = [];
const pending: Promise<Response>[] = [];
let admin: Sql;
let observer: Sql;
let left: Sql;
let right: Sql;
let schemaOwned = false;
let fixture: string;
let migration: string;

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function boundInput(name: string, digest: string) {
    const bytes = readFileSync(`${ROOT}/inputs/${name}`);
    assert.equal(hash(bytes), digest);
    return bytes.toString("utf8");
}

function connection(application: string) {
    const client = postgres({
        host: SOCKET,
        path: SOCKET_FILE,
        port: 55441,
        username: ROLE,
        database: DATABASE,
        ssl: false,
        max: 1,
        prepare: false,
        fetch_types: false,
        connect_timeout: 3,
        idle_timeout: 5,
        max_lifetime: 0,
        onnotice: () => {},
        connection: {
            application_name: application,
            search_path: SCHEMA,
            statement_timeout: 10000,
            lock_timeout: 5000,
            timezone: "UTC",
        },
    });
    // Assert the parsed destination before the first lazy query connects.
    assert.equal(client.options.path, SOCKET_FILE);
    assert.equal(client.options.user, ROLE);
    assert.equal(client.options.database, DATABASE);
    clients.push(client);
    return client;
}

async function identity(client: Sql) {
    const [row] = await client`
        select current_database() as database, current_user as role,
               current_setting('data_directory') as data,
               current_setting('unix_socket_directories') as socket,
               current_setting('listen_addresses') as listen,
               current_setting('port') as port,
               current_setting('cluster_name') as cluster,
               current_setting('server_version_num') as version,
               current_setting('search_path') as search_path,
               inet_server_addr() as tcp_address
    `;
    expect(row).toEqual({
        database: DATABASE,
        role: ROLE,
        data: `${ROOT}/pgdata`,
        socket: SOCKET,
        listen: "",
        port: "55441",
        cluster: "td020-095b2116-private",
        version: "180004",
        search_path: SCHEMA,
        tcp_address: null,
    });
}

const app = new Hono<{ Variables: { userId: number } }>();
app.use("*", async (c, next) => {
    const userId = Number(c.req.header("x-synthetic-owner"));
    assert.ok([1, 2].includes(userId));
    c.set("userId", userId);
    await next();
});
app.onError(() => new Response("Private contract request failed", { status: 500 }));
app.route("/api/settings", settingsRoutes);

function put(body: Record<string, unknown>, owner = 1) {
    const request = Promise.resolve(
        app.request("/api/settings", {
            method: "PUT",
            headers: { "Content-Type": "application/json", "x-synthetic-owner": String(owner) },
            body: JSON.stringify(body),
        }),
    );
    pending.push(request);
    void request.catch(() => {}); // Observed again in afterEach, including unexpected rejection.
    return request;
}

async function settings(owner = 1): Promise<Settings> {
    const response = await app.request("/api/settings", {
        headers: { "x-synthetic-owner": String(owner) },
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as { data: Settings }).data;
}

async function row(owner = 1) {
    const rows =
        await observer`select to_jsonb(s) as value from user_settings s where user_id = ${owner}`;
    expect(rows).toHaveLength(1);
    return rows[0].value as Record<string, unknown>;
}

async function reset(migrated = true) {
    assert.ok(schemaOwned);
    await admin`drop table if exists td020_settings_contract.user_settings`;
    await admin`drop table if exists td020_settings_contract.users`;
    await admin.unsafe(fixture).simple();
    if (migrated) {
        await admin.unsafe(migration).simple();
        await admin`update user_settings set jellyfin_auto_delete_user_id = ${A}, jellyfin_auto_delete_enabled = false`;
    }
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
}

async function withWriteLock(
    kind: "row" | "table",
    mutation: string | null,
    body: (blockerPid: number) => Promise<void>,
) {
    const ready = deferred<number>();
    const release = deferred<void>();
    const holding = admin
        .begin(async (tx) => {
            if (kind === "row")
                await tx`select user_id from user_settings where user_id = 1 for update`;
            else await tx`lock table user_settings in share mode`;
            const [backend] = await tx`select pg_backend_pid() as pid`;
            ready.resolve(Number(backend.pid));
            await release.promise;
            if (mutation) await tx.unsafe(mutation).simple();
        })
        .then(
            () => ({ error: null }),
            (error: unknown) => {
                ready.reject(error);
                return { error };
            },
        );
    let failed = false;
    let bodyError: unknown;
    try {
        await body(await ready.promise);
    } catch (error) {
        failed = true;
        bodyError = error;
    } finally {
        release.resolve();
    }
    const result = await holding;
    if (failed && result.error) throw new AggregateError([bodyError, result.error]);
    if (failed) throw bodyError;
    if (result.error) throw result.error;
}

async function waitForWrites(names: string[], blockerPid: number): Promise<Waiter[]> {
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
        const rows = await observer<Waiter[]>`
            select pid, backend_start::text as started, application_name
            from pg_catalog.pg_stat_activity
            where datname = ${DATABASE} and usename = ${ROLE}
              and application_name = any(string_to_array(${names.join(",")}, ','))
              and state = 'active' and wait_event_type = 'Lock'
              and ltrim(query) like 'insert into "user_settings"%'
              and ${blockerPid} = any(pg_catalog.pg_blocking_pids(pid))
        `;
        if (rows.length === names.length) {
            expect(new Set(rows.map((entry) => entry.application_name))).toEqual(new Set(names));
            expect(new Set(rows.map((entry) => entry.pid)).size).toBe(names.length);
            return Array.from(rows);
        }
        await delay(10);
    }
    throw new Error("Private PG write did not reach the verified lock gate");
}

beforeAll(async () => {
    // Preparation alone never authorizes a run. A reviewed controller must bind a
    // successful, stopped smoke and this exact test before this gate can exist.
    assert.equal(process.env.TD020_EVIDENCE_ROOT, ROOT);
    assert.equal(process.env.TD020_SOCKET, SOCKET);
    assert.equal(process.env.TD020_PORT, "55441");
    assert.equal(process.env.TD020_ROLE, ROLE);
    assert.equal(process.env.TD020_DATABASE, DATABASE);
    assert.equal(process.env.DATABASE_URL, undefined);
    assert.equal(process.env.PGPASSWORD, undefined);
    assert.equal(process.env.PGSERVICE, undefined);
    assert.equal(process.env.PGPASSFILE, `${ROOT}/controls/empty-passfile`);
    assert.equal(process.env.PGSERVICEFILE, `${ROOT}/controls/empty-service.conf`);
    assert.equal(readFileSync(process.env.PGPASSFILE).length, 0);
    assert.equal(readFileSync(process.env.PGSERVICEFILE).length, 0);
    const approval = JSON.parse(readFileSync(`${ROOT}/api-runtime-approval.json`, "utf8"));
    assert.equal(approval.status, "APPROVED_PRIVATE_API_RUN");
    assert.equal(approval.root, ROOT);
    assert.equal(approval.testSha256, hash(readFileSync(fileURLToPath(import.meta.url))));
    assert.match(approval.smokeResult, /^outputs\/[a-z0-9-]+smoke-result\.json$/);
    const smokeBytes = readFileSync(`${ROOT}/${approval.smokeResult}`);
    assert.equal(hash(smokeBytes), approval.smokeSha256);
    const smoke = JSON.parse(smokeBytes.toString("utf8"));
    assert.equal(smoke.status, "PASS_STOPPED");
    assert.equal(smoke.stopped, true);
    const config = JSON.parse(readFileSync(`${ROOT}/cluster.json`, "utf8"));
    assert.equal(config.socketFile, SOCKET_FILE);
    assert.equal(realpathSync(SOCKET), SOCKET);
    const directory = statSync(SOCKET);
    // /tmp cleanup removed the original socket directory; the recreated one is
    // recorded in the versioned amendment, so cluster.json keeps its old value.
    const socketAmendment = JSON.parse(readFileSync(`${ROOT}/socket-state-r3.json`, "utf8"));
    assert.equal(directory.ino, socketAmendment.new.socketDirectoryInode);
    assert.notEqual(config.socketDirectoryInode, socketAmendment.new.socketDirectoryInode);
    assert.equal(directory.uid, process.getuid!());
    assert.equal(directory.mode & 0o777, 0o700);
    assert.ok(statSync(SOCKET_FILE).isSocket());
    fixture = boundInput(
        "settings-pre-0024.sql",
        "fe342da89b4d4faf9db40b399080861cc628ab9c61e04f2c80696264f1d2426c",
    );
    migration = boundInput(
        "0024_jellyfin_delete_user_binding.sql",
        "76a077a0b5726f78c3fd3f0e4420caa97fe597c7d46a426a28b58182cc91b9f2",
    );
    vi.stubGlobal("fetch", io.fetch);
    admin = connection("td020-api-contract-admin");
    observer = connection("td020-api-contract-observer");
    left = connection("td020-api-contract-left");
    right = connection("td020-api-contract-right");
    for (const client of clients) await identity(client);
    // Refuse a foreign schema, but rebuild our own leftover from earlier attempts.
    const existing = await admin`
        select pg_catalog.pg_get_userbyid(nspowner) as owner
        from pg_catalog.pg_namespace where nspname = ${SCHEMA}
    `;
    if (existing.length) {
        assert.deepEqual(
            existing.map((row) => row.owner),
            [ROLE],
        );
        await admin`drop schema td020_settings_contract cascade`;
    }
    await admin`create schema td020_settings_contract`;
    schemaOwned = true;
});

beforeEach(async () => {
    pending.length = 0;
    io.db.mockReset().mockReturnValue(drizzle(left, { schema: { userSettings } }));
    io.schedule.mockReset().mockResolvedValue(undefined);
    io.fetch.mockClear();
    await reset();
});

afterEach(async () => {
    const results = await Promise.allSettled(pending);
    expect(results.filter((result) => result.status === "rejected")).toEqual([]);
    expect(io.fetch).not.toHaveBeenCalled();
});

afterAll(async () => {
    try {
        await Promise.all(clients.map((client) => client.end({ timeout: 3 })));
    } finally {
        vi.unstubAllGlobals();
    }
});

describe("private PostgreSQL settings contract", () => {
    it("replays 0024 twice without default, backfill or existing setting changes", async () => {
        await reset(false);
        const before =
            await observer`select to_jsonb(s) as value from user_settings s order by user_id`;
        await admin.unsafe(migration).simple();
        await admin.unsafe(migration).simple();
        const columns = await observer`
            select data_type, is_nullable, column_default from information_schema.columns
            where table_schema = ${SCHEMA} and table_name = 'user_settings'
              and column_name = 'jellyfin_auto_delete_user_id'
        `;
        expect(Array.from(columns)).toEqual([
            { data_type: "text", is_nullable: "YES", column_default: null },
        ]);
        const after =
            await observer`select to_jsonb(s) - 'jellyfin_auto_delete_user_id' as value from user_settings s order by user_id`;
        expect(Array.from(after)).toEqual(Array.from(before));
        const filled =
            await observer`select user_id from user_settings where jellyfin_auto_delete_user_id is not null`;
        expect(filled).toHaveLength(0);
    });

    it("keeps generic legacy saves available but rejects unmigrated Jellyfin writes", async () => {
        await reset(false);
        expect((await settings()).jellyfinAutoDeleteBindingAvailable).toBe(false);
        const before = await row();
        expect(
            (await put({ displayLanguage: "en-US", jellyfinAutoDeleteEnabled: true })).status,
        ).toBe(503);
        expect(await row()).toEqual(before);
        expect(io.schedule).not.toHaveBeenCalled();
        expect((await put({ displayLanguage: "en-US" })).status).toBe(200);
        expect((await row()).display_language).toBe("en-US");
    });

    it("binds a normalized GUID without inheriting an old enabled flag", async () => {
        await admin`update user_settings set jellyfin_auto_delete_user_id = null, jellyfin_auto_delete_enabled = true where user_id = 1`;
        const revision = (await settings()).jellyfinAutoDeleteBindingRevision;
        expect(
            (
                await put({
                    jellyfinAutoDeleteUserId: "11111111-2222-3333-4444-555555555555",
                    jellyfinAutoDeleteBindingRevision: revision,
                })
            ).status,
        ).toBe(200);
        expect(await row()).toMatchObject({
            jellyfin_auto_delete_user_id: A,
            jellyfin_auto_delete_enabled: false,
        });
    });

    it("switches a bound account with deletion off unless explicitly enabled", async () => {
        await admin`update user_settings set jellyfin_auto_delete_enabled = true where user_id = 1`;
        const revision = (await settings()).jellyfinAutoDeleteBindingRevision;
        expect(
            (
                await put({
                    jellyfinAutoDeleteUserId: B,
                    jellyfinAutoDeleteBindingRevision: revision,
                })
            ).status,
        ).toBe(200);
        expect(await row()).toMatchObject({
            jellyfin_auto_delete_user_id: B,
            jellyfin_auto_delete_enabled: false,
        });
    });

    it("enables only with the current revision and rejects its replay after the state changes", async () => {
        const revision = (await settings()).jellyfinAutoDeleteBindingRevision;
        expect((await put({ jellyfinAutoDeleteEnabled: true })).status).toBe(409);
        expect(
            (
                await put({
                    jellyfinAutoDeleteEnabled: true,
                    jellyfinAutoDeleteBindingRevision: revision,
                })
            ).status,
        ).toBe(200);
        expect((await row()).jellyfin_auto_delete_enabled).toBe(true);
        expect(
            (
                await put({
                    jellyfinAutoDeleteEnabled: true,
                    jellyfinAutoDeleteBindingRevision: revision,
                })
            ).status,
        ).toBe(409);
    });

    it.each([
        [
            "enabled",
            "update user_settings set jellyfin_auto_delete_enabled = true where user_id = 1",
        ],
        [
            "libraries",
            "update user_settings set jellyfin_auto_delete_library_ids = '[\"lib2\"]' where user_id = 1",
        ],
        [
            "key",
            "update user_settings set jellyfin_api_key = 'SYNTHETIC_CHANGED_KEY' where user_id = 1",
        ],
    ])("rejects a stale revision after %s changes", async (_name, statement) => {
        const revision = (await settings()).jellyfinAutoDeleteBindingRevision;
        await admin.unsafe(statement).simple();
        const before = await row();
        expect(
            (
                await put({
                    jellyfinAutoDeleteEnabled: true,
                    jellyfinAutoDeleteBindingRevision: revision,
                    syncIntervalMinutes: 91,
                })
            ).status,
        ).toBe(409);
        expect(await row()).toEqual(before);
        expect(io.schedule).not.toHaveBeenCalled();
    });

    it("does not let a library-only save bypass revision checking", async () => {
        const before = await row();
        expect((await put({ jellyfinAutoDeleteLibraryIds: ["lib2"] })).status).toBe(409);
        expect(await row()).toEqual(before);
        const revision = (await settings()).jellyfinAutoDeleteBindingRevision;
        expect(
            (
                await put({
                    jellyfinAutoDeleteLibraryIds: ["lib2"],
                    jellyfinAutoDeleteBindingRevision: revision,
                })
            ).status,
        ).toBe(200);
        expect((await row()).jellyfin_auto_delete_library_ids).toBe('["lib2"]');
    });

    it("preserves current Jellyfin fields when a generic save omits them", async () => {
        await admin`update user_settings set jellyfin_auto_delete_enabled = true where user_id = 1`;
        const before = await row();
        expect((await put({ displayLanguage: "en-US" })).status).toBe(200);
        const after = await row();
        for (const key of Object.keys(before).filter((key) => key.startsWith("jellyfin_"))) {
            expect(after[key]).toEqual(before[key]);
        }
        expect(after.display_language).toBe("en-US");
    });

    it.each([
        ["URL", { jellyfinUrl: "https://other.synthetic.invalid" }],
        ["key", { jellyfinApiKey: "SYNTHETIC_PLAINTEXT_NOT_A_REAL_CREDENTIAL" }],
    ] as const)(
        "clears binding and enabled when the connection %s changes",
        async (_name, patch) => {
            await admin`update user_settings set jellyfin_auto_delete_enabled = true where user_id = 1`;
            expect((await put(patch)).status).toBe(200);
            expect(await row()).toMatchObject({
                jellyfin_auto_delete_user_id: null,
                jellyfin_auto_delete_enabled: false,
            });
        },
    );

    it("rejects another owner's revision even with identical connection and binding fields", async () => {
        await admin`update user_settings set jellyfin_auto_delete_library_ids = '["lib1"]' where user_id = 2`;
        const revision = (await settings(1)).jellyfinAutoDeleteBindingRevision;
        const before = await row(2);
        expect(
            (
                await put(
                    {
                        jellyfinAutoDeleteEnabled: true,
                        jellyfinAutoDeleteBindingRevision: revision,
                    },
                    2,
                )
            ).status,
        ).toBe(409);
        expect(await row(2)).toEqual(before);
        expect(io.schedule).not.toHaveBeenCalled();
    });

    it.each([
        ["url", null, "jellyfin_url = 'https://changed.synthetic.invalid'"],
        ["key", null, "jellyfin_api_key = 'SYNTHETIC_NEW_KEY'"],
        ["libraries", null, "jellyfin_auto_delete_library_ids = '[ \"lib1\" ]'"],
        ["binding", null, `jellyfin_auto_delete_user_id = '${B}'`],
        ["enabled", null, "jellyfin_auto_delete_enabled = true"],
        ["null URL", "jellyfin_url = null", "jellyfin_url = 'https://changed.synthetic.invalid'"],
        ["null key", "jellyfin_api_key = null", "jellyfin_api_key = 'SYNTHETIC_NEW_KEY'"],
        [
            "null libraries",
            "jellyfin_auto_delete_library_ids = null",
            "jellyfin_auto_delete_library_ids = '[\"lib1\"]'",
        ],
        [
            "null binding",
            "jellyfin_auto_delete_user_id = null",
            `jellyfin_auto_delete_user_id = '${B}'`,
        ],
    ])(
        "uses real CAS for a concurrent %s change and never schedules the rejected save",
        async (_name, initial, change) => {
            if (initial)
                await admin
                    .unsafe(`update user_settings set ${initial} where user_id = 1`)
                    .simple();
            let response!: Promise<Response>;
            await withWriteLock(
                "row",
                `update user_settings set ${change} where user_id = 1`,
                async (pid) => {
                    response = put({ displayLanguage: "en-US", syncIntervalMinutes: 91 });
                    await waitForWrites(["td020-api-contract-left"], pid);
                },
            );
            expect((await response).status).toBe(409);
            expect(await row()).toMatchObject({
                display_language: "zh-CN",
                sync_interval_minutes: 60,
            });
            const changed = await observer.unsafe(
                `select (${change.replace(" = ", " is not distinct from ")}) as preserved from user_settings where user_id = 1`,
            );
            expect(changed[0].preserved).toBe(true);
            expect(io.schedule).not.toHaveBeenCalled();
        },
    );

    it("lets only one concurrent first save create settings and schedule its interval", async () => {
        await admin`delete from user_settings where user_id = 2`;
        io.db
            .mockReset()
            .mockReturnValueOnce(drizzle(left, { schema: { userSettings } }))
            .mockReturnValueOnce(drizzle(right, { schema: { userSettings } }));
        let first!: Promise<Response>;
        let second!: Promise<Response>;
        await withWriteLock("table", null, async (pid) => {
            first = put({ syncIntervalMinutes: 81 }, 2);
            second = put({ syncIntervalMinutes: 82 }, 2);
            await waitForWrites(["td020-api-contract-left", "td020-api-contract-right"], pid);
        });
        const responses = await Promise.all([first, second]);
        expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
        expect((await row(2)).sync_interval_minutes).toBe(responses[0].status === 200 ? 81 : 82);
        expect(io.schedule).toHaveBeenCalledExactlyOnceWith(2);
    });

    it("fails a blocked save after terminating only its verified private backend", async () => {
        const before = await row();
        let response!: Promise<Response>;
        await withWriteLock("row", null, async (pid) => {
            response = put({ displayLanguage: "en-US", syncIntervalMinutes: 91 });
            const [blocked] = await waitForWrites(["td020-api-contract-left"], pid);
            const killed = await observer`
                select pg_catalog.pg_terminate_backend(pid) as terminated
                from pg_catalog.pg_stat_activity
                where pid = ${blocked.pid}
                  and backend_start::text = ${blocked.started}
                  and datname = ${DATABASE} and usename = ${ROLE}
                  and application_name = 'td020-api-contract-left'
                  and state = 'active' and wait_event_type = 'Lock'
                  and ${pid} = any(pg_catalog.pg_blocking_pids(pid))
                  and pid <> pg_catalog.pg_backend_pid()
                  and ltrim(query) like 'insert into "user_settings"%'
            `;
            expect(Array.from(killed)).toEqual([{ terminated: true }]);
        });
        expect((await response).status).toBe(500);
        expect(await row()).toEqual(before);
        expect(io.schedule).not.toHaveBeenCalled();
    });
});
