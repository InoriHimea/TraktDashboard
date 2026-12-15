import { describe, expect, it, vi } from "vitest";
import { runHistoryOverlapAudit } from "../services/history-overlap-audit.js";

function fixture() {
    return {
        scope: {
            userId: "test-user",
            workId: "test-show",
            start: "2026-01-01T00:00:00Z",
            end: "2026-01-02T00:00:00Z",
            capturedAt: "2026-01-02T01:00:00Z",
            origin: "cache",
        },
        coverage: {
            complete: true,
            expectedRecords: 1,
            expectedPages: null,
            receivedPages: [],
            stableSnapshot: true,
        },
        candidateWindowHours: 72,
        events: [
            {
                id: "record-1",
                userId: "test-user",
                workId: "test-show",
                mediaId: "episode-1",
                mediaType: "episode",
                provider: "test-provider",
                accountId: "test-account",
                externalEventId: "external-1",
                watchedAt: "2026-01-01T10:00:00Z",
                timestampKind: "unknown",
                timestampPrecisionMs: null,
                clockDomain: "synthetic-clock",
                runtimeSeconds: null,
                runtimeSource: "unknown",
                session: null,
                attempt: null,
            },
        ],
    };
}

describe("read-only history overlap audit entry", () => {
    it("only reads an explicitly supplied JSON input once", () => {
        const read = vi.fn(() => JSON.stringify(fixture()));
        const result = runHistoryOverlapAudit(["--input", "synthetic.json"], read);
        expect(result.exitCode).toBe(0);
        expect(read).toHaveBeenCalledExactlyOnceWith("synthetic.json");
        const report = JSON.parse(result.stdout);
        expect(report).toMatchObject({
            automaticAction: "none",
            duplicateDecision: "not-determined",
            realtimeCloudVerified: false,
        });
        expect(report.sourceKind).toBe("cache");
        expect(result.stderr).toBe("");
    });

    it("prints help without reading a file or loading configuration", () => {
        const read = vi.fn();
        expect(runHistoryOverlapAudit(["--help"], read).exitCode).toBe(0);
        expect(read).not.toHaveBeenCalled();
    });

    it.each(
        [
            [],
            ["--apply"],
            ["--input"],
            ["--input", "one.json", "--apply"],
            ["--input", "one.json", "two.json"],
            ["--input", ".env"],
            ["--input", "backup.sqlite3"],
            ["--output", "one.json"],
            ["--input", ""],
        ].map((args) => [args]),
    )("rejects unsupported arguments before any file access", (args) => {
        const read = vi.fn();
        const result = runHistoryOverlapAudit(args, read);
        expect(result.exitCode).toBe(1);
        expect(result.stdout).toBe("");
        expect(read).not.toHaveBeenCalled();
    });

    it("returns an explicit incomplete status, not a successful clearance", () => {
        const data = fixture();
        data.coverage.complete = false;
        const result = runHistoryOverlapAudit(["--input", "synthetic.json"], () =>
            JSON.stringify(data),
        );
        expect(result.exitCode).toBe(2);
        expect(JSON.parse(result.stdout).status).toBe("incomplete");
        expect(JSON.parse(result.stdout).duplicateDecision).toBe("not-determined");
    });

    it("does not echo malformed JSON or file errors containing private data", () => {
        for (const read of [
            () => '{"private":"synthetic-private-marker"',
            () => {
                throw new Error("synthetic-private-marker");
            },
        ]) {
            const result = runHistoryOverlapAudit(["--input", "synthetic.json"], read);
            expect(result.exitCode).toBe(1);
            expect(result.stdout).toBe("");
            expect(result.stderr).not.toContain("synthetic-private-marker");
        }
    });

    it("rejects unexpected private fields instead of copying them to the report", () => {
        const result = runHistoryOverlapAudit(["--input", "synthetic.json"], () =>
            JSON.stringify({ ...fixture(), access_token: "synthetic-private-marker" }),
        );
        expect(result.exitCode).toBe(1);
        expect(result.stdout + result.stderr).not.toContain("synthetic-private-marker");
    });

    it("rejects oversized input before JSON parsing", () => {
        const result = runHistoryOverlapAudit(["--input", "synthetic.json"], () =>
            " ".repeat(1_048_577),
        );
        expect(result.exitCode).toBe(1);
        expect(result.stdout).toBe("");
    });

    it("never changes supplied input or asks a reader to write anything", () => {
        const data = fixture();
        const text = JSON.stringify(data);
        const read = vi.fn(() => text);
        const result = runHistoryOverlapAudit(["--input", "synthetic.json"], read);
        expect(result.exitCode).toBe(0);
        expect(JSON.stringify(data)).toBe(text);
        expect(read.mock.calls).toEqual([["synthetic.json"]]);
        expect(JSON.parse(result.stdout).historyWrites).toBe(0);
    });
});
