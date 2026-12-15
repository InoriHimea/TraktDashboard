import type { RssManualPausePreview } from "@trakt-dashboard/types";

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
    return (
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.keys(value).length === keys.length &&
        keys.every((key) => Object.hasOwn(value, key))
    );
}
function invalid(): never {
    throw new Error("RSS_MANUAL_PAUSE_RESPONSE_INVALID");
}
function data(response: unknown) {
    if (!fields(response, ["data"])) return invalid();
    return response.data;
}
function timestamp(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.length <= 32 &&
        Number.isFinite(Date.parse(value)) &&
        new Date(value).toISOString() === value
    );
}

export function readManualPauseAvailability(response: unknown): boolean {
    const value = data(response);
    if (
        !fields(value, ["enabled", "scope", "automatic"]) ||
        typeof value.enabled !== "boolean" ||
        value.scope !== "whole-task" ||
        value.automatic !== false
    )
        return invalid();
    return value.enabled;
}

export function readManualPausePreview(
    response: unknown,
    taskId: number,
    revision: number,
): RssManualPausePreview {
    const value = data(response);
    if (
        !fields(value, [
            "taskId",
            "enabled",
            "connectionRevision",
            "observedAt",
            "expiresAt",
            "confirmation",
            "scope",
            "automatic",
        ]) ||
        value.taskId !== taskId ||
        value.connectionRevision !== revision ||
        typeof value.enabled !== "boolean" ||
        !timestamp(value.observedAt) ||
        value.scope !== "whole-task" ||
        value.automatic !== false
    )
        return invalid();
    if (value.enabled) {
        if (
            !timestamp(value.expiresAt) ||
            Date.parse(value.expiresAt) - Date.parse(value.observedAt) !== 120_000 ||
            typeof value.confirmation !== "string" ||
            value.confirmation.length > 24_000 ||
            !/^v1:[a-f0-9]{24}:(?:[a-f0-9]{2})+:[a-f0-9]{32}$/.test(value.confirmation)
        )
            return invalid();
    } else if (value.expiresAt !== null || value.confirmation !== null) return invalid();
    return value as unknown as RssManualPausePreview;
}

export interface ManualPauseNotice {
    kind:
        | "notStarted"
        | "targetHeld"
        | "uncertain"
        | "observedDisabled"
        | "notAttempted"
        | "expired"
        | "pending";
    historical: boolean;
    blocked: boolean;
}
const notStarted = new Set([
    "PAUSE_NOT_OPTED_IN",
    "SCHEDULER_REBUILD_NOT_ACCEPTED",
    "INVALID_INPUT",
    "OPERATION_KEY_MISMATCH",
    "TARGET_HELD",
    "JOURNAL_UNAVAILABLE",
]);
const notAttempted = new Set([
    "PAUSE_NOT_OPTED_IN",
    "SCHEDULER_REBUILD_NOT_ACCEPTED",
    "INVALID_INPUT",
    "PRE_READ_FAILED",
    "TARGET_NOT_UNIQUE",
    "TARGET_UNSUPPORTED",
    "SNAPSHOT_MISMATCH",
]);
const uncertain = {
    post: new Set(["POST_EXCEPTION", "ACK_UNACCEPTED"]),
    readback: new Set(["READBACK_FAILED", "READBACK_MISMATCH"]),
    unknown: new Set(["ADAPTER_EXCEPTION"]),
};

export function readManualPauseResult(response: unknown): ManualPauseNotice {
    const value = data(response);
    if (
        fields(value, ["status", "code"]) &&
        value.status === "not_started" &&
        typeof value.code === "string" &&
        notStarted.has(value.code)
    ) {
        const blocked = value.code === "TARGET_HELD" || value.code === "OPERATION_KEY_MISMATCH";
        return { kind: blocked ? "targetHeld" : "notStarted", historical: false, blocked };
    }
    if (
        fields(value, ["status", "phase"]) &&
        value.status === "storage_uncertain" &&
        (value.phase === "claim" || value.phase === "completion")
    )
        return { kind: "uncertain", historical: false, blocked: true };
    const historical = fields(value, ["status", "record"]) && value.status === "historical_replay";
    if (!historical && !(fields(value, ["status", "result"]) && value.status === "recorded"))
        return invalid();
    const outcome = historical ? value.record : value.result;
    if (fields(outcome, ["status"])) {
        if (
            outcome.status === "handler_ack_and_disabled_observed" ||
            outcome.status === "disabled_observed_without_post"
        )
            return { kind: "observedDisabled", historical, blocked: false };
        if (historical && outcome.status === "started")
            return { kind: "pending", historical, blocked: true };
    }
    if (
        fields(outcome, ["status", "code"]) &&
        outcome.status === "not_attempted" &&
        typeof outcome.code === "string" &&
        notAttempted.has(outcome.code)
    )
        return {
            kind: outcome.code === "PAUSE_NOT_OPTED_IN" ? "expired" : "notAttempted",
            historical,
            blocked: false,
        };
    if (
        fields(outcome, ["status", "phase", "code"]) &&
        outcome.status === "uncertain" &&
        (outcome.phase === "post" || outcome.phase === "readback" || outcome.phase === "unknown") &&
        typeof outcome.code === "string" &&
        uncertain[outcome.phase].has(outcome.code)
    )
        return { kind: "uncertain", historical, blocked: true };
    return invalid();
}
