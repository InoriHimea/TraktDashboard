import { defineConfig } from "vitest/config";

// Explicit opt-in suite: never attach to DATABASE_URL or start the application/workers.
export default defineConfig({
    test: {
        environment: "node",
        include: [
            "integration-tests/rss-manual-pause-postgres.test.ts",
            "integration-tests/postgres-transaction-disconnect.test.ts",
            "integration-tests/release-migrations-postgres.test.ts",
        ],
        fileParallelism: false,
        dangerouslyIgnoreUnhandledErrors: false,
        testTimeout: 15_000,
        hookTimeout: 60_000,
    },
});
