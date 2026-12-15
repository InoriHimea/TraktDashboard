import { createHash } from "node:crypto";
import { z } from "zod";
import type { RssLifecyclePreview } from "@trakt-dashboard/types";

export const rssLifecyclePolicySchema = z
    .object({
        enabled: z.boolean(),
        intervalMinutes: z.number().int().min(5).max(1440),
        expectedRevision: z.number().int().min(0).max(2_147_483_646),
    })
    .strict();

export const lifecyclePreviewSchema = z
    .object({
        draftId: z.number().int().positive(),
        evaluatedAt: z.string().datetime(),
        decision: z.enum(["pause-candidate", "keep", "blocked"]),
        reasons: z
            .array(
                z.enum([
                    "invalid-binding",
                    "episode-range-unverified",
                    "show-missing",
                    "season-missing",
                    "episode-catalog-incomplete",
                    "air-dates-unknown",
                    "not-fully-aired",
                    "not-fully-watched",
                    "watch-dates-unknown",
                    "buffer-active",
                    "sync-unavailable",
                    "sync-running",
                    "sync-failed",
                    "metadata-unavailable",
                    "delete-queued",
                    "protected",
                    "protection-unknown",
                ]),
            )
            .max(32),
        readOnly: z.literal(true),
        executionAllowed: z.literal(false),
        remoteVerified: z.literal(false),
        freshness: z.literal("unverified"),
        evidence: z
            .object({
                expectedEpisodes: z.number().int().min(1).max(1000).nullable(),
                knownEpisodes: z.number().int().min(0).max(1001),
                airedEpisodes: z.number().int().min(0).max(1001),
                watchedEpisodes: z.number().int().min(0).max(1001),
                lastAirDate: z.string().datetime().nullable(),
                bufferUntil: z.string().datetime().nullable(),
                resetAt: z.string().datetime().nullable(),
                syncStatus: z.string().max(100).nullable(),
                lastSyncAt: z.string().datetime().nullable(),
                metadataUpdatedAt: z.string().datetime().nullable(),
            })
            .strict(),
    })
    .strict();

export const hashLifecycleEvidence = (value: string) =>
    createHash("sha256").update(value).digest("hex");

export function fingerprintLifecyclePreview(input: RssLifecyclePreview): string {
    const { evaluatedAt: _evaluatedAt, ...preview } = lifecyclePreviewSchema.parse(input);
    return hashLifecycleEvidence(
        JSON.stringify({ ...preview, reasons: [...preview.reasons].sort() }),
    );
}

export function isRssLifecycleWorkerEnabled(
    value = process.env.RSS_LIFECYCLE_DRY_RUN_ENABLED,
): boolean {
    return value === "true";
}
