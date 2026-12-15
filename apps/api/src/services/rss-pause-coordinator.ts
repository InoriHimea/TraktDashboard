import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
    pauseNasRssTask,
    rssPauseAuthorizationWindowSchema,
    rssPauseAuthorizationSignalSchema,
    type NasRssPauseIntent,
    type NasRssPauseIo,
} from "./rss-nas-pause.js";
import {
    rssPauseClaimResultSchema,
    rssPauseClaimSchema,
    rssPauseOutcomeSchema,
    type RssPauseClaimInput,
    type RssPauseHistory,
    type RssPauseJournal,
    type RssPauseRecordedOutcome,
} from "./rss-pause-record.js";

const maxWireBytes = 65_536;
const inputSchema = rssPauseClaimSchema
    .omit({ requestDigest: true })
    .extend({ pauseRequestWire: z.string().min(1).max(maxWireBytes) })
    .strict();
export type RssPauseCoordinationResult =
    | {
          status: "not_started";
          code:
              | "PAUSE_NOT_OPTED_IN"
              | "SCHEDULER_REBUILD_NOT_ACCEPTED"
              | "INVALID_INPUT"
              | "OPERATION_KEY_MISMATCH"
              | "TARGET_HELD"
              | "JOURNAL_UNAVAILABLE";
      }
    | { status: "historical_replay"; record: RssPauseHistory }
    | { status: "recorded"; result: RssPauseRecordedOutcome }
    | { status: "storage_uncertain"; phase: "claim" | "completion" };

/**
 * Default-off, unwired coordination in a caller-declared partition, not target authorization.
 * Keys must be retained. Historical observations are never a current NAS state check.
 * A completion receipt can be lost after COMMIT released the target: do not rotate keys to retry.
 */
export async function coordinateRssPause(
    journal: RssPauseJournal,
    io: NasRssPauseIo,
    input: unknown,
    intent: NasRssPauseIntent = {},
): Promise<RssPauseCoordinationResult> {
    let fixed: RssPauseClaimInput;
    let pauseRequest: unknown;
    let claim: RssPauseJournal["claim"];
    let complete: RssPauseJournal["complete"];
    let fixedIo: NasRssPauseIo;
    let authorizationWindow: NasRssPauseIntent["authorizationWindow"];
    let authorizationSignal: AbortSignal | undefined;
    try {
        if (intent.allowPauseForThisCall !== true) {
            return { status: "not_started", code: "PAUSE_NOT_OPTED_IN" };
        }
        if (intent.acceptGlobalSchedulerRebuild !== true) {
            return { status: "not_started", code: "SCHEDULER_REBUILD_NOT_ACCEPTED" };
        }
        const parsed = inputSchema.safeParse(input);
        if (!parsed.success) return { status: "not_started", code: "INVALID_INPUT" };
        const { pauseRequestWire: wire, ...scope } = parsed.data;
        if (
            Buffer.byteLength(wire, "utf8") > maxWireBytes ||
            Buffer.from(wire, "utf8").toString("utf8") !== wire
        ) {
            return { status: "not_started", code: "INVALID_INPUT" };
        }
        pauseRequest = JSON.parse(wire);
        if (
            pauseRequest === null ||
            typeof pauseRequest !== "object" ||
            Array.isArray(pauseRequest) ||
            !Object.hasOwn(pauseRequest, "taskId") ||
            (pauseRequest as Record<string, unknown>).taskId !== scope.remoteTaskId
        ) {
            return { status: "not_started", code: "INVALID_INPUT" };
        }
        fixed = Object.freeze({
            ...scope,
            requestDigest: createHash("sha256").update(wire, "utf8").digest("hex"),
        });
        authorizationWindow = rssPauseAuthorizationWindowSchema
            .optional()
            .parse(intent.authorizationWindow);
        authorizationSignal = rssPauseAuthorizationSignalSchema
            .optional()
            .parse(intent.authorizationSignal);
        claim = journal.claim.bind(journal);
        complete = journal.complete.bind(journal);
        fixedIo = { list: io.list.bind(io), postJson: io.postJson.bind(io) };
    } catch {
        return { status: "not_started", code: "INVALID_INPUT" };
    }

    let token: string;
    try {
        const receipt = rssPauseClaimResultSchema.parse(await claim(fixed));
        switch (receipt.kind) {
            case "replay":
                return { status: "historical_replay", record: receipt.record };
            case "key-mismatch":
                return { status: "not_started", code: "OPERATION_KEY_MISMATCH" };
            case "target-held":
                return { status: "not_started", code: "TARGET_HELD" };
            case "unavailable":
                return { status: "not_started", code: "JOURNAL_UNAVAILABLE" };
            case "claimed":
                token = receipt.claimToken;
        }
    } catch {
        return { status: "storage_uncertain", phase: "claim" };
    }

    let outcome: RssPauseRecordedOutcome;
    try {
        outcome = rssPauseOutcomeSchema.parse(
            await pauseNasRssTask(fixedIo, pauseRequest, {
                allowPauseForThisCall: true,
                acceptGlobalSchedulerRebuild: true,
                authorizationWindow,
                authorizationSignal,
            }),
        );
    } catch {
        outcome = { status: "uncertain", phase: "unknown", code: "ADAPTER_EXCEPTION" };
    }
    try {
        Object.freeze(outcome);
        if ((await complete(fixed, token, outcome)) !== true) {
            return { status: "storage_uncertain", phase: "completion" };
        }
    } catch {
        return { status: "storage_uncertain", phase: "completion" };
    }
    return { status: "recorded", result: outcome };
}
