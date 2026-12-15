import { existsSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Sql } from "postgres";
import type { RssManualPausePreview } from "@trakt-dashboard/types";
import { startTemporaryPostgres } from "./temporary-postgres.js";

const boundary = vi.hoisted(() => ({
    url: "",
    socket: "",
    pools: [] as { client: Sql; max: number }[],
}));
// Track/close real driver pools and reject any destination except this test's own cluster.
// SQL, transactions, schema, getDb, journal and all service logic remain unmocked.
vi.mock("postgres", async (importOriginal) => {
    const original = await importOriginal<{ default: typeof import("postgres") }>();
    return {
        ...original,
        default: (url: string, options: Parameters<typeof original.default>[1] = {}) => {
            if (!boundary.url || url !== boundary.url)
                throw new Error("TEST_DATABASE_DESTINATION_REJECTED");
            const client = original.default(url, options);
            if (
                client.options.path !== `${boundary.socket}/.s.PGSQL.55439` ||
                client.options.user !== "rss_test"
            )
                throw new Error("TEST_DATABASE_SOCKET_REJECTED");
            boundary.pools.push({ client, max: client.options.max });
            return client;
        },
    };
});

const origin = "https://nas.example.test";
const secret = "synthetic-postgres-manual-pause-secret-32";
const releases: (() => void)[] = [];
const pending: Promise<unknown>[] = [];
let cluster: ReturnType<typeof startTemporaryPostgres>;
let admin: Sql;
let writer: Sql;
let services: typeof import("../src/services/rss-manual-pause.js");
let saveConnection: (typeof import("../src/services/rss.js"))["saveRssConnection"];
let journalFactory: (typeof import("../src/services/rss-pause-journal.js"))["createRssPauseJournal"];
let encrypt: (typeof import("../src/lib/encrypt.js"))["encryptToken"];
const tasks = new Map<number, boolean>();
let postHook: (() => Promise<void>) | undefined;
let readHook: (() => Promise<void>) | undefined;
const fetchMock = vi.fn<typeof fetch>();
const success = { status: "recorded", result: { status: "handler_ack_and_disabled_observed" } };

function gate() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
        release = resolve;
    });
    releases.push(release);
    return { promise, release };
}
function track<T>(promise: Promise<T>): Promise<T> {
    pending.push(promise);
    void promise.catch(() => {});
    return promise;
}
function rawTask(id: number) {
    return {
        id,
        name: "SYNTHETIC_TASK",
        address: ["https://rss.example.test/feed"],
        parser: [7],
        interval: "30",
        uses: "D",
        uses_text: "下载",
        state: tasks.get(id) ?? true,
        proxy: false,
        include: "",
        exclude: "",
        filter: "1000",
        filter_name: "默认",
        download_setting: 1,
        save_path: "/SYNTHETIC",
        recognization: "Y",
        over_edition: 0,
        sites: null,
        filter_args: null,
        counter: "1",
        update_time: "2026-11-01",
    };
}
function response(body: unknown) {
    const value = new Response(JSON.stringify(body));
    Object.defineProperty(value, "url", { value: `${origin}/do` });
    return value;
}
const preview = (id = 42) =>
    services.previewRssManualPause(1, { taskId: id, expectedConnectionRevision: 4 });
const confirm = (value: RssManualPausePreview) =>
    services.confirmRssManualPause(1, {
        confirmation: value.confirmation,
        confirmWholeTask: true,
        acceptGlobalSchedulerRebuild: true,
    });
const postCount = () =>
    fetchMock.mock.calls.filter(
        ([, init]) => JSON.parse(String(init?.body)).cmd === "check_userrss_task",
    ).length;
const claimInput = (extra = {}) => ({
    userId: 1,
    operationKey: randomBytes(32).toString("hex"),
    connectionNamespace: "a".repeat(64),
    connectionGeneration: 1,
    remoteTaskId: 42,
    requestDigest: "b".repeat(64),
    ...extra,
});
async function waitForWriterLock() {
    await vi.waitFor(
        async () => {
            const rows = await admin`select pid from pg_stat_activity
            where wait_event_type = 'Lock' and query like 'update "rss_connections"%'`;
            expect(rows).toHaveLength(1);
        },
        { timeout: 5_000, interval: 10 },
    );
}

beforeAll(async () => {
    cluster = startTemporaryPostgres();
    boundary.url = cluster.url;
    boundary.socket = cluster.socket;
    for (const name of Object.keys(process.env)) {
        if (name.startsWith("PG")) vi.stubEnv(name, undefined);
    }
    vi.stubEnv("PGHOST", cluster.socket);
    vi.stubEnv("PGPORT", "55439");
    vi.stubEnv("PGUSER", "rss_test");
    vi.stubEnv("DATABASE_URL", cluster.url);
    vi.stubEnv("PGPASSFILE", `${cluster.root}/no-credentials`);
    vi.stubEnv("API_SECRET", secret);
    vi.stubEnv("RSS_MANUAL_PAUSE_ENABLED", "true");
    vi.stubEnv("RSS_NAS_ALLOWED_ORIGINS", origin);
    vi.stubGlobal("fetch", fetchMock);
    const { default: postgres } = await import("postgres");
    admin = postgres(cluster.url, {
        max: 2,
        connection: { application_name: "rss-pg-admin", statement_timeout: 5_000 },
    });
    writer = postgres(cluster.url, {
        max: 1,
        connection: { application_name: "rss-pg-writer", statement_timeout: 8_000 },
    });
    // Minimal parent identity fixture; RSS tables/indexes/checks are the actual migration SQL.
    await admin`create table users (id integer primary key)`;
    await admin`insert into users (id) values (1), (2)`;
    for (const name of [
        "0020_rss_push.sql",
        "0022_rss_pause_actions.sql",
        "0023_rss_connection_revision.sql",
    ]) {
        for (const statement of cluster.migration(name).split("--> statement-breakpoint")) {
            if (statement.trim()) await admin.unsafe(statement);
        }
    }
    services = await import("../src/services/rss-manual-pause.js");
    ({ saveRssConnection: saveConnection } = await import("../src/services/rss.js"));
    ({ createRssPauseJournal: journalFactory } =
        await import("../src/services/rss-pause-journal.js"));
    ({ encryptToken: encrypt } = await import("../src/lib/encrypt.js"));
});

beforeEach(async () => {
    await admin`truncate rss_pause_actions, rss_connections`;
    await admin`insert into rss_connections (user_id, origin, revision, session_cookie_cipher)
        values (1, ${origin}, 4, ${encrypt("session=SYNTHETIC", secret)})`;
    tasks.clear();
    postHook = undefined;
    readHook = undefined;
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url, init) => {
        if (url !== `${origin}/do` || init?.method !== "POST")
            throw new Error("TEST_HTTP_DESTINATION_REJECTED");
        const body = JSON.parse(String(init.body));
        if (body.cmd === "get_userrss_task") {
            await readHook?.();
            return response({ code: 0, detail: rawTask(body.data.id) });
        }
        if (
            body.cmd !== "check_userrss_task" ||
            body.data.flag !== "disable" ||
            body.data.ids.length !== 1
        )
            throw new Error("TEST_HTTP_COMMAND_REJECTED");
        await postHook?.();
        tasks.set(body.data.ids[0], false);
        return response({ code: 0, msg: "" });
    });
});
afterEach(async () => {
    releases.splice(0).forEach((release) => release());
    await Promise.allSettled(pending.splice(0));
});
afterAll(async () => {
    try {
        await Promise.all(boundary.pools.map(({ client }) => client.end({ timeout: 1 })));
    } finally {
        try {
            cluster?.stop();
            if (cluster) expect(existsSync(cluster.root)).toBe(false);
        } finally {
            vi.unstubAllGlobals();
            vi.unstubAllEnvs();
        }
    }
});

describe("manual RSS pause with an owned PostgreSQL cluster", () => {
    it("uses Unix sockets only and rejects other database destinations", async () => {
        const [row] = await admin`select inet_server_addr() as address, current_user as name,
            current_setting('listen_addresses') as listeners`;
        expect(row).toEqual({ address: null, name: "rss_test", listeners: "" });
        const { default: postgres } = await import("postgres");
        expect(() => postgres("postgres://unapproved.invalid/db")).toThrow(
            "TEST_DATABASE_DESTINATION_REJECTED",
        );
    });

    it("commits one claim for concurrent identical confirmations and replays without HTTP", async () => {
        const value = await preview();
        const hold = gate();
        postHook = () => hold.promise;
        const first = track(confirm(value));
        await vi.waitFor(() => expect(postCount()).toBe(1));
        const repeats = await Promise.all(Array.from({ length: 12 }, () => confirm(value)));
        expect(repeats).toEqual(
            Array.from({ length: 12 }, () => ({
                status: "historical_replay",
                record: { status: "started" },
            })),
        );
        expect(postCount()).toBe(1);
        const [during] = await admin`select status from rss_pause_actions`;
        expect(during.status).toBe("started");
        hold.release();
        expect(await first).toEqual(success);
        const calls = fetchMock.mock.calls.length;
        expect(await confirm(value)).toEqual({
            status: "historical_replay",
            record: success.result,
        });
        expect(fetchMock).toHaveBeenCalledTimes(calls);
        expect(await admin`select id from rss_pause_actions`).toHaveLength(1);
    });

    it("holds a target across different operation keys while a write is pending", async () => {
        const firstPreview = await preview();
        const otherPreview = await preview();
        const hold = gate();
        postHook = () => hold.promise;
        const first = track(confirm(firstPreview));
        await vi.waitFor(() => expect(postCount()).toBe(1));
        expect(await confirm(otherPreview)).toEqual({ status: "not_started", code: "TARGET_HELD" });
        expect(postCount()).toBe(1);
        hold.release();
        expect(await first).toEqual(success);
    });

    it("rejects preview and confirm with NOWAIT while a configuration writer holds the row", async () => {
        const value = await preview();
        fetchMock.mockClear();
        const locked = gate();
        const hold = gate();
        const transaction = track(
            writer.begin(async (tx) => {
                await tx`update rss_connections set revision = 5 where user_id = 1`;
                locked.release();
                await hold.promise;
            }),
        );
        await locked.promise;
        await expect(preview()).rejects.toMatchObject({ status: 502 });
        await expect(confirm(value)).rejects.toMatchObject({ status: 503 });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(await admin`select id from rss_pause_actions`).toHaveLength(0);
        hold.release();
        await transaction;
        await expect(confirm(value)).rejects.toMatchObject({ status: 409 });
    });

    it("keeps configuration updates blocked through the final readback", async () => {
        const value = await preview();
        const hold = gate();
        const reading = gate();
        let reads = 0;
        readHook = async () => {
            if (++reads === 2) {
                reading.release();
                await hold.promise;
            }
        };
        const operation = track(confirm(value));
        await reading.promise;
        const update = track(
            saveConnection(1, {
                origin,
                expectedRevision: 4,
                sessionCookie: "session=SYNTHETIC_CHANGED",
                allowCreateDisabled: false,
            }),
        );
        await waitForWriterLock();
        const [before] = await admin`select revision from rss_connections where user_id = 1`;
        expect(before.revision).toBe(4);
        hold.release();
        expect(await operation).toEqual(success);
        await update;
        const [after] = await admin`select revision from rss_connections where user_id = 1`;
        expect(after.revision).toBe(5);
    });

    it("allows journal progress when all ten application pool connections hold row locks", async () => {
        const values = await Promise.all(Array.from({ length: 10 }, (_, i) => preview(100 + i)));
        const hold = gate();
        postHook = () => hold.promise;
        const operations = values.map((value) => track(confirm(value)));
        await vi.waitFor(() => expect(postCount()).toBe(10), { timeout: 5_000, interval: 10 });
        const [held] = await admin`select count(*)::integer as count from pg_stat_activity
            where state = 'idle in transaction' and query like '%rss_connections%'`;
        expect(held.count).toBe(10);
        expect(boundary.pools.some(({ max }) => max === 10)).toBe(true);
        expect(await admin`select id from rss_pause_actions where status = 'started'`).toHaveLength(
            10,
        );
        hold.release();
        expect(await Promise.all(operations)).toEqual(values.map(() => success));
    });

    it("keeps journal claims and completion across an explicit outer SQL rollback", async () => {
        const journal = journalFactory(admin);
        const input = claimInput();
        await expect(
            writer.begin(async (tx) => {
                await tx`select user_id from rss_connections where user_id = 1 for share nowait`;
                const claim = await journal.claim(input);
                if (claim.kind !== "claimed") throw new Error("Missing claim winner");
                expect(
                    await journal.complete(input, claim.claimToken, {
                        status: "handler_ack_and_disabled_observed",
                    }),
                ).toBe(true);
                throw new Error("SYNTHETIC_OUTER_ROLLBACK");
            }),
        ).rejects.toThrow("SYNTHETIC_OUTER_ROLLBACK");
        expect(await journal.claim(input)).toEqual({ kind: "replay", record: success.result });
    });

    it("records a revoked claim without NAS IO when its configuration lock is lost while claim waits", async () => {
        const value = await preview();
        fetchMock.mockClear();
        const locked = gate();
        const hold = gate();
        const blocker = track(
            writer.begin(async (tx) => {
                await tx`lock table rss_pause_actions in access exclusive mode`;
                locked.release();
                await hold.promise;
            }),
        );
        await locked.promise;
        const operation = track(confirm(value));
        await vi.waitFor(async () => {
            const blocked = await admin`select pid from pg_stat_activity
                where wait_event_type = 'Lock' and query like 'insert into "rss_pause_actions"%'`;
            expect(blocked).toHaveLength(1);
        });
        const holders = await admin`select pid from pg_stat_activity
            where state = 'idle in transaction' and query like '%rss_connections%'`;
        expect(holders).toHaveLength(1);
        await admin`select pg_terminate_backend(${holders[0].pid})`;
        expect(await operation).toEqual({ status: "storage_uncertain", phase: "completion" });
        hold.release();
        await blocker;
        await vi.waitFor(async () => {
            const [row] = await admin`select status, result_code from rss_pause_actions`;
            expect(row).toEqual({ status: "not_attempted", result_code: "PAUSE_NOT_OPTED_IN" });
        });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("never dispatches a pause after losing the configuration lock during pre-read", async () => {
        const value = await preview();
        const reading = gate();
        const hold = gate();
        readHook = async () => {
            reading.release();
            await hold.promise;
        };
        const operation = track(confirm(value));
        await reading.promise;
        expect(postCount()).toBe(0);
        const holders = await admin`select pid from pg_stat_activity
            where state = 'idle in transaction' and query like '%rss_connections%'`;
        expect(holders).toHaveLength(1);
        await admin`select pg_terminate_backend(${holders[0].pid})`;
        expect(await operation).toEqual({ status: "storage_uncertain", phase: "completion" });
        await saveConnection(1, {
            origin,
            expectedRevision: 4,
            sessionCookie: "session=SYNTHETIC_REPLACED",
            allowCreateDisabled: false,
        });
        hold.release();
        await vi.waitFor(async () => {
            const [row] =
                await admin`select finished_at is not null as finished from rss_pause_actions`;
            expect(row.finished).toBe(true);
        });
        expect(postCount()).toBe(0);
        const [row] = await admin`select status, result_code from rss_pause_actions`;
        expect(row).toEqual({ status: "not_attempted", result_code: "PAUSE_NOT_OPTED_IN" });
    });

    it("keeps a completed journal after the outer connection transaction is terminated", async () => {
        const value = await preview();
        const hold = gate();
        postHook = () => hold.promise;
        const operation = track(confirm(value));
        await vi.waitFor(() => expect(postCount()).toBe(1));
        const holders = await admin`select pid from pg_stat_activity
            where state = 'idle in transaction' and query like '%rss_connections%'`;
        expect(holders).toHaveLength(1);
        const [killed] = await admin`select pg_terminate_backend(${holders[0].pid}) as stopped`;
        expect(killed.stopped).toBe(true);
        // A disconnect can reject the outer transaction before the HTTP callback settles.
        // The caller must see uncertainty, while the independent journal can still finish.
        expect(await operation).toEqual({ status: "storage_uncertain", phase: "completion" });
        hold.release();
        await vi.waitFor(async () => {
            const [row] = await admin`select status from rss_pause_actions`;
            expect(row.status).toBe(success.result.status);
        });
        const [stored] =
            await admin`select status, finished_at is not null as finished from rss_pause_actions`;
        expect(stored.status).toBe(success.result.status);
        expect(stored.finished).toBe(true);
        expect(await confirm(value)).toEqual({
            status: "historical_replay",
            record: success.result,
        });
        expect(postCount()).toBe(1);
    });

    it("persists uncertainty and blocks a new key even after credentials and revision change", async () => {
        const value = await preview();
        postHook = async () => {
            throw new Error("SYNTHETIC_LOST_ACK");
        };
        const outcome = { status: "uncertain", phase: "post", code: "POST_EXCEPTION" };
        expect(await confirm(value)).toEqual({ status: "recorded", result: outcome });
        expect(await confirm(value)).toEqual({ status: "historical_replay", record: outcome });
        await saveConnection(1, {
            origin,
            expectedRevision: 4,
            sessionCookie: "session=SYNTHETIC_CHANGED",
            allowCreateDisabled: false,
        });
        const next = await services.previewRssManualPause(1, {
            taskId: 42,
            expectedConnectionRevision: 5,
        });
        expect(await confirm(next)).toEqual({ status: "not_started", code: "TARGET_HELD" });
        expect(postCount()).toBe(1);
        const [row] = await admin`select status, result_code from rss_pause_actions`;
        expect(row).toEqual({ status: "uncertain", result_code: "POST_EXCEPTION" });
    });

    it("arbitrates simultaneous unique-index claims and enforces completion ownership", async () => {
        const journal = journalFactory(admin);
        const input = claimInput();
        const claims = await Promise.all(Array.from({ length: 8 }, () => journal.claim(input)));
        const winners = claims.filter((claim) => claim.kind === "claimed");
        expect(winners).toHaveLength(1);
        expect(claims.filter((claim) => claim.kind === "replay")).toHaveLength(7);
        const winner = winners[0];
        if (winner.kind !== "claimed") throw new Error("Missing claim winner");
        expect(
            await journal.complete(input, randomUUID(), {
                status: "handler_ack_and_disabled_observed",
            }),
        ).toBe(false);
        expect(await journal.claim({ ...input, requestDigest: "c".repeat(64) })).toEqual({
            kind: "key-mismatch",
        });
        expect(
            await journal.complete(input, winner.claimToken, {
                status: "handler_ack_and_disabled_observed",
            }),
        ).toBe(true);
        expect(
            await journal.complete(input, winner.claimToken, {
                status: "handler_ack_and_disabled_observed",
            }),
        ).toBe(false);
        expect(await journal.claim(claimInput())).toMatchObject({ kind: "claimed" });
    });

    it("uses the partial unique index for different keys and retains uncertain target holds", async () => {
        const journal = journalFactory(admin);
        const inputs = Array.from({ length: 8 }, () => claimInput());
        const claims = await Promise.all(inputs.map((input) => journal.claim(input)));
        const index = claims.findIndex((claim) => claim.kind === "claimed");
        expect(claims.filter((claim) => claim.kind === "claimed")).toHaveLength(1);
        expect(claims.filter((claim) => claim.kind === "target-held")).toHaveLength(7);
        const winner = claims[index];
        if (winner.kind !== "claimed") throw new Error("Missing claim winner");
        expect(
            await journal.complete(inputs[index], winner.claimToken, {
                status: "uncertain",
                phase: "readback",
                code: "READBACK_FAILED",
            }),
        ).toBe(true);
        expect(await journal.claim(claimInput())).toEqual({ kind: "target-held" });
        expect(await journal.claim(claimInput({ userId: 2 }))).toMatchObject({ kind: "claimed" });
    });
});
