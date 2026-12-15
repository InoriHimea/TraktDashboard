import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import postgres, { type Sql } from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startTemporaryPostgres } from "./temporary-postgres.js";
import postgresTestConfig from "../vitest.postgres.config.js";

const drivers = [
    { name: "ESM", create: postgres },
    { name: "CommonJS", create: createRequire(import.meta.url)("postgres") as typeof postgres },
];
let cluster: ReturnType<typeof startTemporaryPostgres>;
let admin: Sql;
const clients: Sql[] = [];
const releases: (() => void)[] = [];
const unexpectedErrors: unknown[] = [];
const recordUnexpectedError = (error: unknown) => {
    unexpectedErrors.push(error);
};

function gate() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
        release = resolve;
    });
    releases.push(release);
    return { promise, release };
}
function client(
    create: typeof postgres,
    options: postgres.Options<Record<string, never>> & { max_pipeline?: number } = {},
) {
    const sql = create(cluster.url, { max: 1, connect_timeout: 2, backoff: () => 0, ...options });
    clients.push(sql);
    expect(sql.options.path).toBe(`${cluster.socket}/.s.PGSQL.55439`);
    expect(sql.options.user).toBe("rss_test");
    return sql;
}
async function closeConnection(pid: number) {
    const [result] = await admin`select pg_terminate_backend(${pid}) as terminated`;
    expect(result.terminated).toBe(true);
}
async function flushLateCallback() {
    // The closed begin() promise settles before its callback. Let the driver's deferred writes
    // run as well: Vitest must still fail on any uncaught exception (no error suppression here).
    await delay(50);
}

beforeAll(async () => {
    // Observe without removing Vitest's handlers or swallowing uncaught exceptions.
    process.on("uncaughtExceptionMonitor", recordUnexpectedError);
    process.on("unhandledRejection", recordUnexpectedError);
    expect(postgresTestConfig.test?.dangerouslyIgnoreUnhandledErrors).toBe(false);
    cluster = startTemporaryPostgres();
    for (const name of Object.keys(process.env))
        if (name.startsWith("PG")) vi.stubEnv(name, undefined);
    vi.stubEnv("PGHOST", cluster.socket);
    vi.stubEnv("PGPORT", "55439");
    vi.stubEnv("PGUSER", "rss_test");
    vi.stubEnv("PGPASSFILE", `${cluster.root}/no-credentials`);
    vi.stubEnv("DATABASE_URL", cluster.url);
    admin = client(postgres);
    await admin`create table driver_guard (id integer primary key)`;
});
beforeEach(async () => {
    await admin`truncate driver_guard`;
});
afterEach(async () => {
    releases.splice(0).forEach((release) => release());
    await flushLateCallback();
    const closing = clients.splice(1);
    await Promise.all(closing.map((sql) => sql.end({ timeout: 1 })));
    expect(unexpectedErrors).toEqual([]);
});
afterAll(async () => {
    try {
        await Promise.all(clients.map((sql) => sql.end({ timeout: 1 })));
    } finally {
        try {
            cluster?.stop();
            if (cluster) expect(existsSync(cluster.root)).toBe(false);
        } finally {
            vi.unstubAllEnvs();
            process.off("uncaughtExceptionMonitor", recordUnexpectedError);
            process.off("unhandledRejection", recordUnexpectedError);
            expect(unexpectedErrors).toEqual([]);
        }
    }
});

for (const driver of drivers) {
    describe(`${driver.name} transaction disconnect regression`, () => {
        it("preserves normal commit, rollback and savepoint rollback", async () => {
            const sql = client(driver.create);
            await sql.begin(async (tx) => {
                await tx`insert into driver_guard values (1)`;
                await expect(
                    tx.savepoint(async (nested) => {
                        await nested`insert into driver_guard values (2)`;
                        throw new Error("SYNTHETIC_SAVEPOINT_ROLLBACK");
                    }),
                ).rejects.toThrow("SYNTHETIC_SAVEPOINT_ROLLBACK");
                await tx`insert into driver_guard values (3)`;
            });
            await expect(
                sql.begin(async (tx) => {
                    await tx`insert into driver_guard values (4)`;
                    throw new Error("SYNTHETIC_ROLLBACK");
                }),
            ).rejects.toThrow("SYNTHETIC_ROLLBACK");
            expect(await admin`select id from driver_guard order by id`).toEqual([
                { id: 1 },
                { id: 3 },
            ]);
        });

        for (const outcome of ["resolve", "reject", "prepare"] as const) {
            const command = { resolve: "commit", reject: "rollback", prepare: "prepare" }[outcome];
            it(`does not ${command} a new transaction when an old callback finishes after reconnect`, async () => {
                const statements: string[] = [];
                const sql = client(driver.create, {
                    debug: (_connection, query) => {
                        statements.push(query);
                    },
                });
                const oldReady = gate();
                const oldHold = gate();
                let oldPid = 0;
                const old = sql.begin(async (tx) => {
                    [{ pid: oldPid }] = await tx`select pg_backend_pid() as pid`;
                    if (outcome === "prepare") tx.prepare("td035_late_prepare");
                    oldReady.release();
                    await oldHold.promise;
                    if (outcome === "reject") throw new Error("SYNTHETIC_LATE_FAILURE");
                });
                const rejected = expect(old).rejects.toMatchObject({ code: "CONNECTION_CLOSED" });
                await oldReady.promise;
                await closeConnection(oldPid);
                await rejected;

                const newReady = gate();
                const newHold = gate();
                const current = sql.begin(async (tx) => {
                    const [row] = await tx`select pg_backend_pid() as pid`;
                    expect(row.pid).not.toBe(oldPid);
                    await tx`insert into driver_guard values (5)`;
                    newReady.release();
                    await newHold.promise;
                    expect(await tx`select id from driver_guard`).toEqual([{ id: 5 }]);
                });
                void current.catch(() => {});
                try {
                    await newReady.promise;
                    oldHold.release();
                    await flushLateCallback();
                    // A late COMMIT must not expose this row; a late ROLLBACK must not erase it.
                    expect(await admin`select id from driver_guard`).toHaveLength(0);
                    if (outcome === "prepare") {
                        expect(
                            statements.some((query) => /^prepare transaction\b/i.test(query)),
                        ).toBe(false);
                        expect(
                            await admin`select gid from pg_prepared_xacts where gid = 'td035_late_prepare'`,
                        ).toHaveLength(0);
                    }
                } finally {
                    newHold.release();
                }
                await current;
                expect(await admin`select id from driver_guard`).toEqual([{ id: 5 }]);
            });
        }

        it("rejects late SQL from the closed transaction without running it on the reused connection", async () => {
            const sql = client(driver.create);
            const ready = gate();
            const hold = gate();
            let tx!: postgres.TransactionSql;
            let pid = 0;
            const old = sql.begin(async (connection) => {
                tx = connection;
                [{ pid }] = await tx`select pg_backend_pid() as pid`;
                ready.release();
                await hold.promise;
            });
            const rejected = expect(old).rejects.toMatchObject({ code: "CONNECTION_CLOSED" });
            await ready.promise;
            await closeConnection(pid);
            await rejected;
            await sql`select 1`;
            await expect(tx`insert into driver_guard values (7)`).rejects.toMatchObject({
                code: "CONNECTION_CLOSED",
            });
            hold.release();
            await flushLateCallback();
            expect(await admin`select id from driver_guard`).toHaveLength(0);
            expect(await sql`select 1 as value`).toEqual([{ value: 1 }]);
        });

        it("rejects a savepoint first requested after disconnect without sending SQL or entering its callback", async () => {
            const statements: string[] = [];
            const sql = client(driver.create, {
                debug: (_connection, query) => {
                    statements.push(query);
                },
            });
            const ready = gate();
            const hold = gate();
            let tx!: postgres.TransactionSql;
            let pid = 0;
            const old = sql.begin(async (connection) => {
                tx = connection;
                [{ pid }] = await tx`select pg_backend_pid() as pid`;
                ready.release();
                await hold.promise;
            });
            const rejected = expect(old).rejects.toMatchObject({ code: "CONNECTION_CLOSED" });
            await ready.promise;
            await closeConnection(pid);
            await rejected;
            const [reconnected] = await sql`select pg_backend_pid() as pid`;
            expect(reconnected.pid).not.toBe(pid);
            const before = [...statements];
            const callback = vi.fn(async (nested: postgres.TransactionSql) => {
                await nested`insert into driver_guard values (8)`;
            });
            await expect(tx.savepoint(callback)).rejects.toMatchObject({
                code: "CONNECTION_CLOSED",
            });
            expect(callback).not.toHaveBeenCalled();
            expect(statements).toEqual(before);
            hold.release();
            await flushLateCallback();
            expect(await admin`select id from driver_guard`).toHaveLength(0);
        });

        it("rejects nested savepoint completion after disconnect", async () => {
            const sql = client(driver.create);
            const ready = gate();
            const hold = gate();
            let pid = 0;
            let nested!: Promise<unknown>;
            const old = sql.begin(async (tx) => {
                nested = tx.savepoint(async (savepoint) => {
                    [{ pid }] = await savepoint`select pg_backend_pid() as pid`;
                    ready.release();
                    await hold.promise;
                });
                return nested;
            });
            const rejected = expect(old).rejects.toMatchObject({ code: "CONNECTION_CLOSED" });
            await ready.promise;
            await closeConnection(pid);
            await rejected;
            const nestedRejected = expect(nested).rejects.toMatchObject({
                code: "CONNECTION_CLOSED",
            });
            hold.release();
            await nestedRejected;
            await flushLateCallback();
            expect(await sql`select 1 as value`).toEqual([{ value: 1 }]);
        });

        it("settles queued transaction queries instead of leaving them pending after disconnect", async () => {
            const sql = client(driver.create, { max_pipeline: 1 });
            const ready = gate();
            let pid = 0;
            let queued!: Promise<PromiseSettledResult<unknown>[]>;
            const old = sql.begin(async (tx) => {
                [{ pid }] = await tx`select pg_backend_pid() as pid`;
                queued = Promise.allSettled([
                    tx`select pg_sleep(10)`.execute(),
                    ...Array.from({ length: 4 }, (_, i) =>
                        tx`insert into driver_guard values (${10 + i})`.execute(),
                    ),
                ]);
                ready.release();
                await queued;
            });
            const rejected = expect(old).rejects.toMatchObject({ code: "CONNECTION_CLOSED" });
            await ready.promise;
            await vi.waitFor(async () => {
                const [row] =
                    await admin`select wait_event from pg_stat_activity where pid = ${pid}`;
                expect(row.wait_event).toBe("PgSleep");
            });
            await closeConnection(pid);
            await rejected;
            let results: PromiseSettledResult<unknown>[] | undefined;
            void queued.then((value) => {
                results = value;
            });
            await vi.waitFor(() => expect(results).toHaveLength(5));
            expect(results!.every((result) => result.status === "rejected")).toBe(true);
            // The in-flight sleep may receive PostgreSQL's 57P01 before close. Unsent queries
            // must instead receive the driver's connection-close error, never a write TypeError.
            for (const result of results!.slice(1)) {
                expect(result).toMatchObject({
                    status: "rejected",
                    reason: { code: "CONNECTION_CLOSED" },
                });
            }
            await flushLateCallback();
            expect(await admin`select id from driver_guard`).toHaveLength(0);
        });
    });
}
