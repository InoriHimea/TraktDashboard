import { describe, expect, it } from "vitest";
import { evaluateRssLifecycle, type RssLifecycleFacts } from "../services/rss-lifecycle-rules.js";

const now = new Date("2026-10-16T12:00:00Z");
const day = 86_400_000;
const before = (days: number) => new Date(now.getTime() - days * day);
function facts(): RssLifecycleFacts {
    return {
        draftId: 12,
        binding: {
            tmdbId: 42,
            season: 2,
            title: "合成作品",
            aliases: [],
            confirmSingleSeasonFeed: true,
        },
        show: { id: 4, lastSyncedAt: before(1) },
        season: { id: 8, episodeCount: 2 },
        episodes: [
            {
                id: 10,
                seasonId: 8,
                episodeNumber: 1,
                airDate: before(15),
                watchedAt: before(2),
                unknownWatchDate: false,
            },
            {
                id: 11,
                seasonId: 8,
                episodeNumber: 2,
                airDate: before(8),
                watchedAt: before(1),
                unknownWatchDate: false,
            },
        ],
        resetAt: null,
        sync: { status: "completed", lastSyncAt: before(1), failedShows: [], hasError: false },
        exclusions: [],
        deleteQueued: false,
    };
}
function result(change: (input: RssLifecycleFacts) => void = () => {}) {
    const input = facts();
    change(input);
    return evaluateRssLifecycle(input, now);
}

describe("RSS season lifecycle local evidence (no remote state or execution)", () => {
    it("offers only a local season pause candidate after full coverage and the air-date buffer", () => {
        expect(result()).toMatchObject({
            decision: "pause-candidate",
            reasons: [],
            evidence: {
                expectedEpisodes: 2,
                knownEpisodes: 2,
                airedEpisodes: 2,
                watchedEpisodes: 2,
                lastAirDate: before(8).toISOString(),
                bufferUntil: before(1).toISOString(),
            },
        });
    });
    it("always labels even the best local candidate as read-only, unverified and non-executable", () => {
        expect(result()).toMatchObject({
            readOnly: true,
            executionAllowed: false,
            remoteVerified: false,
            freshness: "unverified",
        });
        expect(result()).not.toHaveProperty("remoteTaskId");
        expect(result()).not.toHaveProperty("delete");
    });
    it("does not invent a freshness TTL or treat timestamps as a verified remote snapshot", () => {
        const value = result((f) => {
            f.show!.lastSyncedAt = before(365);
            f.sync!.lastSyncAt = before(366);
        });
        expect(value.freshness).toBe("unverified");
        expect(value.executionAllowed).toBe(false);
        expect(value.evidence.lastSyncAt).toBe(before(366).toISOString());
    });
    it.each([
        null,
        {},
        { tmdbId: 42, season: 0 },
        { tmdbId: -1, season: 2 },
        { tmdbId: 42, season: 2.5 },
    ])("blocks invalid, missing or special-season bindings: %j", (binding) => {
        expect(
            result((f) => {
                f.binding = binding;
            }),
        ).toMatchObject({
            decision: "blocked",
            reasons: expect.arrayContaining(["invalid-binding"]),
        });
    });
    it("blocks resource episode ranges pending an explicit complete-season mapping", () => {
        expect(
            result((f) => {
                f.binding = { ...(f.binding as object), episodeStart: 13, episodeEnd: 14 };
            }),
        ).toMatchObject({
            decision: "blocked",
            reasons: expect.arrayContaining(["episode-range-unverified"]),
        });
    });
    it("allows a null season foreign key only when the show plus season number query has matched", () => {
        expect(
            result((f) => {
                f.episodes[1].seasonId = null;
            }).decision,
        ).toBe("pause-candidate");
    });
    it("blocks a missing exact TMDB match rather than matching by title", () => {
        expect(
            result((f) => {
                f.show = null;
            }),
        ).toMatchObject({ decision: "blocked", reasons: expect.arrayContaining(["show-missing"]) });
    });
    it("blocks missing season metadata", () => {
        expect(
            result((f) => {
                f.season = null;
            }),
        ).toMatchObject({
            decision: "blocked",
            reasons: expect.arrayContaining(["season-missing"]),
        });
    });
    it.each([0, -1, 2.5, 1001, NaN, Infinity])(
        "blocks invalid or unsupported expected counts %s",
        (episodeCount) => {
            expect(
                result((f) => {
                    f.season!.episodeCount = episodeCount;
                }),
            ).toMatchObject({
                decision: "blocked",
                reasons: expect.arrayContaining(["episode-catalog-incomplete"]),
            });
        },
    );
    it.each([
        (f: RssLifecycleFacts) => {
            f.episodes.pop();
        },
        (f: RssLifecycleFacts) => {
            f.episodes.push({ ...f.episodes[0], id: 12, episodeNumber: 3 });
        },
        (f: RssLifecycleFacts) => {
            f.episodes[1].episodeNumber = 3;
        },
        (f: RssLifecycleFacts) => {
            f.episodes[1].episodeNumber = 1;
        },
        (f: RssLifecycleFacts) => {
            f.episodes[1].id = f.episodes[0].id;
        },
        (f: RssLifecycleFacts) => {
            f.episodes[1].episodeNumber = 0;
        },
        (f: RssLifecycleFacts) => {
            f.episodes[1].seasonId = 99;
        },
    ])("blocks missing/extra/duplicate/ambiguous episode catalogs", (change) => {
        expect(result(change)).toMatchObject({
            decision: "blocked",
            reasons: expect.arrayContaining(["episode-catalog-incomplete"]),
        });
    });
    it.each([null, new Date(NaN)])(
        "blocks unknown/invalid air dates without taking only MAX(valid dates)",
        (airDate) => {
            expect(
                result((f) => {
                    f.episodes[0].airDate = airDate;
                }),
            ).toMatchObject({
                decision: "blocked",
                reasons: expect.arrayContaining(["air-dates-unknown"]),
            });
        },
    );
    it.each(["2026-10-08", "2026-10-08T12:00:00Z", "2026-10-08T20:00:00+08:00"])(
        "parses supported text air dates explicitly: %s",
        (airDate) => {
            expect(
                result((f) => {
                    f.episodes[1].airDate = airDate;
                }).decision,
            ).toBe("pause-candidate");
        },
    );
    it.each([
        "2026-02-30",
        "2026-10-08T12:00:00",
        "2026-10-08 12:00:00",
        "10/08/2026",
        "2026-10-08T25:00:00Z",
        "",
        "not-a-date",
    ])("blocks ambiguous or rollover air date text: %s", (airDate) => {
        expect(
            result((f) => {
                f.episodes[1].airDate = airDate;
            }),
        ).toMatchObject({
            decision: "blocked",
            reasons: expect.arrayContaining(["air-dates-unknown"]),
        });
    });
    it("keeps a season with unaired episodes even if all local episodes are marked watched", () => {
        expect(
            result((f) => {
                f.episodes[1].airDate = before(-1);
            }),
        ).toMatchObject({ decision: "keep", reasons: expect.arrayContaining(["not-fully-aired"]) });
    });
    it("does not mistake the number of watched rows for per-episode coverage", () => {
        expect(
            result((f) => {
                f.episodes[1].watchedAt = null;
            }),
        ).toMatchObject({
            decision: "keep",
            evidence: { watchedEpisodes: 1 },
            reasons: expect.arrayContaining(["not-fully-watched"]),
        });
    });
    it.each([7, 6, 0])(
        "keeps the last-air-date buffer at %s days, including exactly seven days",
        (days) => {
            expect(
                result((f) => {
                    f.episodes[1].airDate = before(days);
                }),
            ).toMatchObject({
                decision: "keep",
                reasons: expect.arrayContaining(["buffer-active"]),
            });
        },
    );
    it("allows the buffer only one millisecond beyond seven days", () => {
        expect(
            result((f) => {
                f.episodes[1].airDate = new Date(now.getTime() - 7 * day - 1);
            }).decision,
        ).toBe("pause-candidate");
    });
    it("uses last airing rather than last viewing for the seven-day buffer", () => {
        expect(
            result((f) => {
                f.episodes.forEach((e) => {
                    e.watchedAt = new Date(now.getTime() - 1000);
                });
            }).decision,
        ).toBe("pause-candidate");
    });
    it.each([null, new Date(NaN), before(-1)])(
        "blocks unknown, invalid and future-only viewing evidence",
        (watchedAt) => {
            expect(
                result((f) => {
                    f.episodes[1].watchedAt = watchedAt;
                    f.episodes[1].unknownWatchDate = true;
                }),
            ).toMatchObject({
                decision: "blocked",
                reasons: expect.arrayContaining(["watch-dates-unknown"]),
            });
        },
    );
    it("does not let an extra unknown-time row cancel a valid dated viewing", () => {
        expect(
            result((f) => {
                f.episodes[1].unknownWatchDate = true;
            }).decision,
        ).toBe("pause-candidate");
    });
    it.each([before(1), before(0)])(
        "does not reuse watch evidence at or before the latest reset",
        (resetAt) => {
            expect(
                result((f) => {
                    f.resetAt = resetAt;
                }),
            ).toMatchObject({
                decision: "keep",
                reasons: expect.arrayContaining(["not-fully-watched"]),
            });
        },
    );
    it("counts only per-episode evidence strictly after reset", () => {
        const value = result((f) => {
            f.resetAt = before(1.5);
        });
        expect(value.evidence.watchedEpisodes).toBe(1);
        expect(value.decision).toBe("keep");
    });
    it.each([new Date(NaN), before(-1)])("blocks an invalid or future reset cursor", (resetAt) => {
        expect(
            result((f) => {
                f.resetAt = resetAt;
            }),
        ).toMatchObject({
            decision: "blocked",
            reasons: expect.arrayContaining(["watch-dates-unknown"]),
        });
    });
    it("keeps metadata and sync timestamps as evidence, not a freshness guarantee", () => {
        expect(result().evidence).toMatchObject({
            metadataUpdatedAt: before(1).toISOString(),
            lastSyncAt: before(1).toISOString(),
            syncStatus: "completed",
        });
    });
    it.each([null, new Date(NaN), before(-1)])(
        "blocks missing/invalid/future metadata time",
        (value) => {
            expect(
                result((f) => {
                    f.show!.lastSyncedAt = value;
                }),
            ).toMatchObject({
                decision: "blocked",
                reasons: expect.arrayContaining(["metadata-unavailable"]),
            });
        },
    );
    it("blocks absent sync state without inserting it", () => {
        expect(
            result((f) => {
                f.sync = null;
            }),
        ).toMatchObject({
            decision: "blocked",
            reasons: expect.arrayContaining(["sync-unavailable"]),
        });
    });
    it("blocks an in-progress sync", () => {
        expect(
            result((f) => {
                f.sync!.status = "running";
            }),
        ).toMatchObject({ decision: "blocked", reasons: expect.arrayContaining(["sync-running"]) });
    });
    it.each(["idle", "error", "unknown", "completed-with-errors"])(
        'blocks non-completed sync status "%s"',
        (status) => {
            expect(
                result((f) => {
                    f.sync!.status = status;
                }),
            ).toMatchObject({
                decision: "blocked",
                reasons: expect.arrayContaining(["sync-failed"]),
            });
        },
    );
    it.each([null, {}, [42], [{ id: 999 }]])(
        "blocks failed or unrecognised failure summaries %j",
        (failedShows) => {
            expect(
                result((f) => {
                    f.sync!.failedShows = failedShows;
                }),
            ).toMatchObject({
                decision: "blocked",
                reasons: expect.arrayContaining(["sync-failed"]),
            });
        },
    );
    it("does not treat completed with an error as a successful full snapshot", () => {
        expect(
            result((f) => {
                f.sync!.hasError = true;
            }),
        ).toMatchObject({ decision: "blocked", reasons: expect.arrayContaining(["sync-failed"]) });
    });
    it.each([null, new Date(NaN), before(-1)])(
        "blocks missing/invalid/future history cursors",
        (lastSyncAt) => {
            expect(
                result((f) => {
                    f.sync!.lastSyncAt = lastSyncAt;
                }),
            ).toMatchObject({
                decision: "blocked",
                reasons: expect.arrayContaining(["sync-unavailable"]),
            });
        },
    );
    it.each([
        { mode: "never", deferUntil: null },
        { mode: "defer", deferUntil: before(-1) },
    ])("respects a matching whole-show or target-season protection", (exclusion) => {
        expect(
            result((f) => {
                f.exclusions = [exclusion];
            }),
        ).toMatchObject({ decision: "blocked", reasons: expect.arrayContaining(["protected"]) });
    });
    it.each([
        { mode: "unknown", deferUntil: null },
        { mode: "defer", deferUntil: null },
        { mode: "defer", deferUntil: new Date(NaN) },
    ])("fails closed for ambiguous exclusions", (exclusion) => {
        expect(
            result((f) => {
                f.exclusions = [exclusion];
            }),
        ).toMatchObject({
            decision: "blocked",
            reasons: expect.arrayContaining(["protection-unknown"]),
        });
    });
    it.each([before(1), now])("ignores expired defers without deleting them", (deferUntil) => {
        expect(
            result((f) => {
                f.exclusions = [{ mode: "defer", deferUntil }];
            }).decision,
        ).toBe("pause-candidate");
    });
    it("flags an existing local delete queue as a conflict, never triggering that job", () => {
        expect(
            result((f) => {
                f.deleteQueued = true;
            }),
        ).toMatchObject({
            decision: "blocked",
            reasons: expect.arrayContaining(["delete-queued"]),
        });
    });
    it("reports blockers even when ordinary keep conditions also apply", () => {
        expect(
            result((f) => {
                f.episodes[1].watchedAt = null;
                f.exclusions = [{ mode: "never", deferUntil: null }];
            }),
        ).toMatchObject({
            decision: "blocked",
            reasons: expect.arrayContaining(["not-fully-watched", "protected"]),
        });
    });
    it("has no state mutation and is deterministic for an explicit evaluation time", () => {
        const input = facts();
        const snapshot = structuredClone(input);
        expect(evaluateRssLifecycle(input, now)).toEqual(evaluateRssLifecycle(input, now));
        expect(input).toEqual(snapshot);
    });
});
