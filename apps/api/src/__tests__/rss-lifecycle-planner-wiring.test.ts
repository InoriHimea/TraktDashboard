import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
const root = resolve(import.meta.dirname, "../../../..");
const read = (name: string) => readFileSync(resolve(root, name), "utf8");
describe("lifecycle planner wiring and migration contract", () => {
    it("documents an independent default-off operator switch", () => {
        expect(read(".env.example")).toContain("RSS_LIFECYCLE_DRY_RUN_ENABLED=false");
    });

    it("appends a newer migration time without pretending old journal order is monotonic", () => {
        const journal = JSON.parse(read("packages/db/drizzle/meta/_journal.json"));
        const tag = "0021_rss_lifecycle_planner";
        expect(journal.entries.filter((entry: { tag: string }) => entry.tag === tag)).toHaveLength(
            1,
        );
        const position = journal.entries.findIndex((entry: { tag: string }) => entry.tag === tag);
        const migration = journal.entries[position];
        expect(migration.idx).toBe(21);
        expect(migration.when).toBeGreaterThan(
            Math.max(
                ...journal.entries.slice(0, position).map((entry: { when: number }) => entry.when),
            ),
        );
        const statements = read(`packages/db/drizzle/${migration.tag}.sql`)
            .split("--> statement-breakpoint")
            .map((s) => s.trim())
            .filter(Boolean);
        expect(statements).toHaveLength(5);
        expect(
            statements.every((s) => /^CREATE (?:TABLE|(?:UNIQUE )?INDEX) IF NOT EXISTS/.test(s)),
        ).toBe(true);
    });
    it("keeps ordering and due-time comparisons in the database rather than millisecond Date projections", () => {
        const source = read("apps/api/src/services/rss-lifecycle-planner.ts");
        expect(source).toContain("statement_timestamp()::text");
        expect(source).toContain("extract(epoch from");
        expect(source).toContain("::timestamptz");
        expect(source).not.toContain(".getTime()");
        expect(source).toContain(".limit(50)");
        expect(source).not.toMatch(/decryptToken|NasRssClient|\bfetch\(/);
    });
});
