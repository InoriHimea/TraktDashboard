import { z } from "zod";

const positiveId = z.number().int().min(1).max(2_147_483_647);
const digest = z
    .string()
    .length(64)
    .regex(/^[a-f0-9]{64}$/);
export const rssPauseClaimSchema = z
    .object({
        userId: positiveId,
        operationKey: digest,
        connectionNamespace: digest,
        connectionGeneration: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
        remoteTaskId: positiveId,
        requestDigest: digest,
    })
    .strict();
export type RssPauseClaimInput = z.infer<typeof rssPauseClaimSchema>;
export const rssPauseTokenSchema = z.string().uuid();

const beforeCode = z.enum([
    "PAUSE_NOT_OPTED_IN",
    "SCHEDULER_REBUILD_NOT_ACCEPTED",
    "INVALID_INPUT",
    "PRE_READ_FAILED",
    "TARGET_NOT_UNIQUE",
    "TARGET_UNSUPPORTED",
    "SNAPSHOT_MISMATCH",
]);
export const rssPauseOutcomeSchema = z.union([
    z.object({ status: z.literal("not_attempted"), code: beforeCode }).strict(),
    z.object({ status: z.literal("disabled_observed_without_post") }).strict(),
    z.object({ status: z.literal("handler_ack_and_disabled_observed") }).strict(),
    z
        .object({
            status: z.literal("uncertain"),
            phase: z.literal("post"),
            code: z.enum(["POST_EXCEPTION", "ACK_UNACCEPTED"]),
        })
        .strict(),
    z
        .object({
            status: z.literal("uncertain"),
            phase: z.literal("readback"),
            code: z.enum(["READBACK_FAILED", "READBACK_MISMATCH"]),
        })
        .strict(),
    z
        .object({
            status: z.literal("uncertain"),
            phase: z.literal("unknown"),
            code: z.literal("ADAPTER_EXCEPTION"),
        })
        .strict(),
]);
export type RssPauseRecordedOutcome = z.infer<typeof rssPauseOutcomeSchema>;
export const rssPauseHistorySchema = z.union([
    z.object({ status: z.literal("started") }).strict(),
    rssPauseOutcomeSchema,
]);
export type RssPauseHistory = z.infer<typeof rssPauseHistorySchema>;
export const rssPauseClaimResultSchema = z.union([
    z.object({ kind: z.literal("claimed"), claimToken: rssPauseTokenSchema }).strict(),
    z.object({ kind: z.literal("replay"), record: rssPauseHistorySchema }).strict(),
    z.object({ kind: z.literal("key-mismatch") }).strict(),
    z.object({ kind: z.literal("target-held") }).strict(),
    z.object({ kind: z.literal("unavailable") }).strict(),
]);
export type RssPauseClaimResult = z.infer<typeof rssPauseClaimResultSchema>;
export interface RssPauseJournal {
    claim(input: RssPauseClaimInput): Promise<RssPauseClaimResult>;
    complete(
        input: RssPauseClaimInput,
        claimToken: string,
        outcome: RssPauseRecordedOutcome,
    ): Promise<boolean>;
}
