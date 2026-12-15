import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Own cluster only: no supplied URL, existing data directory, TCP listener or user credentials. */
export function startTemporaryPostgres() {
    // macOS's per-user temp path can exceed PostgreSQL's Unix socket path limit.
    const base = process.platform === "darwin" ? "/tmp" : tmpdir();
    const root = realpathSync(mkdtempSync(join(base, "td-rss-pg-")));
    const data = join(root, "data");
    const socket = join(root, "socket");
    const log = join(root, "postgres.log");
    mkdirSync(socket, { mode: 0o700 });
    const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, LC_ALL: "C" };
    const run = (command: string, args: string[]) =>
        execFileSync(command, args, { env, encoding: "utf8", timeout: 30_000, stdio: "pipe" });
    let initialized = false;
    try {
        run("initdb", [
            "-D",
            data,
            "-U",
            "rss_test",
            "--auth-local=trust",
            "--auth-host=reject",
            "--no-locale",
            "--encoding=UTF8",
        ]);
        initialized = true;
        run("pg_ctl", [
            "-D",
            data,
            "-l",
            log,
            "-w",
            "-t",
            "15",
            "-o",
            `-h '' -k '${socket}' -p 55439 -c unix_socket_permissions=0700 -c max_connections=32`,
            "start",
        ]);
    } catch (error) {
        // Only this freshly created cluster may be stopped. Retain diagnostics on failure.
        if (initialized) {
            try {
                run("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"]);
            } catch {
                /* May not have started. */
            }
        }
        throw new Error(`Temporary PostgreSQL startup failed; diagnostics retained at ${root}`, {
            cause: error,
        });
    }
    return {
        root,
        socket,
        // postgres.js obtains Unix socket hosts from PGHOST, not libpq's ?host= syntax.
        url: "postgres:///postgres",
        migration(name: string) {
            return readFileSync(
                new URL(`../../../packages/db/drizzle/${name}`, import.meta.url),
                "utf8",
            );
        },
        stop() {
            // Stop must succeed before removal; never delete a potentially live data directory.
            run("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"]);
            rmSync(root, { recursive: true });
        },
    };
}
