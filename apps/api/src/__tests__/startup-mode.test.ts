import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const entrypoint = fileURLToPath(new URL("../../docker-entrypoint.sh", import.meta.url));
const invalidModes = ["health-only ", " ", "unexpected"];
const invalidWorkerFlags = ["false ", "False", "0"];
const startup = vi.hoisted(() => ({
    migrate: vi.fn(),
    scheduler: vi.fn(),
    planner: vi.fn(),
    encrypt: vi.fn(),
}));

vi.mock("../load-env.js", () => ({}));
vi.mock("@trakt-dashboard/db", async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    runMigrations: startup.migrate,
}));
vi.mock("../jobs/scheduler.js", () => ({ startScheduler: startup.scheduler }));
vi.mock("../jobs/rss-lifecycle-planner.js", () => ({ startRssLifecyclePlanner: startup.planner }));
vi.mock("../lib/token-migration.js", () => ({ encryptLegacyTokensAtRest: startup.encrypt }));

function launchEntrypoint(mode: string | undefined, worker?: string) {
    const dir = mkdtempSync(join(tmpdir(), "api-startup-test-"));
    try {
        writeFileSync(join(dir, "bun"), '#!/bin/sh\nprintf "%s:%s\\n" "$API_STARTUP_MODE" "$1"\n', {
            mode: 0o700,
        });
        return spawnSync("/bin/sh", [entrypoint], {
            cwd: dir,
            env: {
                PATH: dir,
                ...(mode === undefined ? {} : { API_STARTUP_MODE: mode }),
                ...(worker === undefined ? {} : { API_QUEUE_WORKER_ENABLED: worker }),
            },
            encoding: "utf8",
            timeout: 5000,
        });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

function launchSteps(stdout: string) {
    return stdout.split("\n").filter((line) => line.includes(":/app/"));
}

describe("startup mode", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("API_QUEUE_WORKER_ENABLED", undefined);
        startup.migrate.mockResolvedValue(undefined);
        startup.scheduler.mockResolvedValue(undefined);
        startup.encrypt.mockResolvedValue(undefined);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.resetModules();
    });

    it.each(invalidModes)("rejects %j in the container before invoking Bun", (mode) => {
        const result = launchEntrypoint(mode);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("Invalid API_STARTUP_MODE");
        expect(launchSteps(result.stdout)).toEqual([]);
    });

    it.each([undefined, "", "normal"])("launches normal mode for %j", (mode) => {
        const result = launchEntrypoint(mode);
        expect(result.status).toBe(0);
        expect(launchSteps(result.stdout)).toEqual([
            "normal:/app/apps/api/src/migrate.ts",
            "normal:/app/apps/api/src/index.ts",
        ]);
    });

    it("starts health-only without a migration", () => {
        const result = launchEntrypoint("health-only");
        expect(result.status).toBe(0);
        expect(launchSteps(result.stdout)).toEqual(["health-only:/app/apps/api/src/index.ts"]);
    });

    it.each(invalidWorkerFlags)("rejects worker flag %j before the container migrates", (flag) => {
        const result = launchEntrypoint("normal", flag);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("Invalid API_QUEUE_WORKER_ENABLED");
        expect(launchSteps(result.stdout)).toEqual([]);
    });

    it("serves normal HTTP routes after migrating without starting the queue worker", async () => {
        vi.stubEnv("API_STARTUP_MODE", "normal");
        vi.stubEnv("API_QUEUE_WORKER_ENABLED", "false");
        const { default: api } = await import("../index.js");
        expect((await api.fetch(new Request("http://localhost/health"))).status).toBe(200);
        expect((await api.fetch(new Request("http://localhost/api/health"))).status).toBe(401);
        expect(startup.migrate).toHaveBeenCalledOnce();
        expect(startup.scheduler).not.toHaveBeenCalled();
    });

    it("retains normal queue startup when the flag is unset", async () => {
        vi.stubEnv("API_STARTUP_MODE", "normal");
        await import("../index.js");
        expect(startup.scheduler).toHaveBeenCalledOnce();
    });

    it("rejects an invalid worker flag before direct startup can write", async () => {
        vi.stubEnv("API_STARTUP_MODE", "normal");
        vi.stubEnv("API_QUEUE_WORKER_ENABLED", "false ");
        await expect(import("../index.js")).rejects.toThrow("Invalid API_QUEUE_WORKER_ENABLED");
        expect(startup.migrate).not.toHaveBeenCalled();
        expect(startup.scheduler).not.toHaveBeenCalled();
    });

    it.each(invalidModes)(
        "rejects %j at direct API startup before any startup work",
        async (mode) => {
            vi.stubEnv("API_STARTUP_MODE", mode);
            await expect(import("../index.js")).rejects.toThrow("Invalid API_STARTUP_MODE");
            expect(startup.migrate).not.toHaveBeenCalled();
            expect(startup.scheduler).not.toHaveBeenCalled();
            expect(startup.planner).not.toHaveBeenCalled();
            expect(startup.encrypt).not.toHaveBeenCalled();
        },
    );
});
