import { useEffect, useId, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import type {
    RssPauseAction,
    RssPauseActionOutcome,
    RssPauseActionPage,
} from "@trakt-dashboard/types";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { Button } from "./ui/Button";

const notAttemptedCodes = new Set([
    "PAUSE_NOT_OPTED_IN",
    "SCHEDULER_REBUILD_NOT_ACCEPTED",
    "INVALID_INPUT",
    "PRE_READ_FAILED",
    "TARGET_NOT_UNIQUE",
    "TARGET_UNSUPPORTED",
    "SNAPSHOT_MISMATCH",
]);
const uncertainCodes: Record<"post" | "readback" | "unknown", ReadonlySet<string>> = {
    post: new Set(["POST_EXCEPTION", "ACK_UNACCEPTED"]),
    readback: new Set(["READBACK_FAILED", "READBACK_MISMATCH"]),
    unknown: new Set(["ADAPTER_EXCEPTION"]),
};
const hintClass = "text-xs leading-relaxed text-[var(--color-text-muted)]";

function hasFields(value: unknown, fields: string[]): value is Record<string, unknown> {
    return (
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.keys(value).length === fields.length &&
        fields.every((field) => Object.hasOwn(value, field))
    );
}

function positiveId(value: unknown): value is number {
    return (
        typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2_147_483_647
    );
}

function timestamp(value: unknown): value is string {
    if (typeof value !== "string") return false;
    const match =
        /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
            value,
        );
    if (!match) return false;
    const year = Number(match[1]),
        month = Number(match[2]),
        day = Number(match[3]);
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return (
        month >= 1 &&
        month <= 12 &&
        day >= 1 &&
        day <= (days[month - 1] ?? 0) &&
        Number.isFinite(Date.parse(value))
    );
}

function knownOutcome(value: unknown): value is RssPauseActionOutcome {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const outcome = value as Record<string, unknown>;
    switch (outcome.status) {
        case "started":
        case "disabled_observed_without_post":
        case "handler_ack_and_disabled_observed":
            return hasFields(outcome, ["status"]);
        case "not_attempted":
            return (
                hasFields(outcome, ["status", "code"]) &&
                typeof outcome.code === "string" &&
                notAttemptedCodes.has(outcome.code)
            );
        case "uncertain":
            return (
                hasFields(outcome, ["status", "phase", "code"]) &&
                (outcome.phase === "post" ||
                    outcome.phase === "readback" ||
                    outcome.phase === "unknown") &&
                typeof outcome.code === "string" &&
                uncertainCodes[outcome.phase].has(outcome.code)
            );
        default:
            return false;
    }
}

function knownAction(value: unknown): value is RssPauseAction {
    return (
        hasFields(value, ["id", "remoteTaskId", "outcome", "createdAt", "finishedAt"]) &&
        positiveId(value.id) &&
        positiveId(value.remoteTaskId) &&
        knownOutcome(value.outcome) &&
        (value.outcome.status === "started") === (value.finishedAt === null) &&
        timestamp(value.createdAt) &&
        (value.finishedAt === null || timestamp(value.finishedAt))
    );
}

function readPage(response: unknown, beforeId?: number): RssPauseActionPage {
    const invalid = () => new Error("RSS_PAUSE_HISTORY_INVALID");
    if (!hasFields(response, ["data"])) throw invalid();
    const page = response.data;
    if (
        !hasFields(page, [
            "actions",
            "nextCursor",
            "historical",
            "remoteVerified",
            "executionAllowed",
        ]) ||
        page.historical !== true ||
        page.remoteVerified !== false ||
        page.executionAllowed !== false ||
        !Array.isArray(page.actions) ||
        page.actions.length > 20 ||
        !page.actions.every(knownAction) ||
        (page.nextCursor !== null && !positiveId(page.nextCursor))
    ) {
        throw invalid();
    }
    let previous = beforeId ?? Infinity;
    for (const action of page.actions) {
        if (action.id >= previous) throw invalid();
        previous = action.id;
    }
    if (page.nextCursor !== null && page.nextCursor !== page.actions.at(-1)?.id) {
        throw invalid();
    }
    return {
        actions: page.actions,
        nextCursor: page.nextCursor,
        historical: true,
        remoteVerified: false,
        executionAllowed: false,
    };
}

export function RssPauseHistory() {
    const titleId = useId();
    const requestSequence = useRef(0);
    const inFlight = useRef(false);
    const [requested, setRequested] = useState(false);
    const [busy, setBusy] = useState(false);
    const [failed, setFailed] = useState(false);
    const [actions, setActions] = useState<RssPauseAction[] | null>(null);
    const [nextCursor, setNextCursor] = useState<number | null>(null);
    // This mutation performs only the explicit local GET; it is not a NAS write.
    const read = useMutation({
        mutationFn: async (beforeId: number | undefined) =>
            readPage(
                beforeId === undefined
                    ? await api.rss.listPauseActions()
                    : await api.rss.listPauseActions(beforeId),
                beforeId,
            ),
        retry: false,
        gcTime: 0,
        networkMode: "always",
    });

    useEffect(
        () => () => {
            requestSequence.current += 1;
        },
        [],
    );

    async function load(beforeId?: number) {
        // React state alone does not guard two clicks in the same render turn.
        if (inFlight.current) return;
        inFlight.current = true;
        const sequence = ++requestSequence.current;
        setRequested(true);
        setBusy(true);
        setFailed(false);
        if (beforeId === undefined) {
            setActions(null);
            setNextCursor(null);
        }
        try {
            const page = await read.mutateAsync(beforeId);
            if (sequence !== requestSequence.current) return;
            setActions((previous) =>
                beforeId === undefined ? page.actions : [...(previous ?? []), ...page.actions],
            );
            setNextCursor(page.nextCursor);
        } catch {
            if (sequence !== requestSequence.current) return;
            setFailed(true);
            setActions(null);
            setNextCursor(null);
        } finally {
            if (sequence === requestSequence.current) {
                inFlight.current = false;
                setBusy(false);
            }
        }
    }

    return (
        <section
            id="rss-pause-history"
            aria-labelledby={titleId}
            aria-busy={busy}
            className="min-w-0 scroll-mt-24 rounded-2xl border border-[var(--color-border-subtle)] bg-[var(--color-surface)] p-4 sm:p-6"
        >
            <h2 id={titleId} className="text-lg font-semibold">
                {t("rss.pauseHistory.title")}
            </h2>
            <p className={`${hintClass} mb-5 mt-1`}>{t("rss.pauseHistory.boundary")}</p>
            <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap">
                <Button
                    type="button"
                    variant="secondary"
                    className="h-auto min-h-11 w-full whitespace-normal py-2.5 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-accent)] sm:w-auto"
                    disabled={busy}
                    onClick={() => void load()}
                >
                    {t(requested ? "rss.pauseHistory.refresh" : "rss.pauseHistory.load")}
                </Button>
                {nextCursor !== null && (
                    <Button
                        type="button"
                        variant="secondary"
                        className="h-auto min-h-11 w-full whitespace-normal py-2.5 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-accent)] sm:w-auto"
                        disabled={busy}
                        onClick={() => void load(nextCursor)}
                    >
                        {t("rss.pauseHistory.older")}
                    </Button>
                )}
            </div>
            {!requested && <p className={`${hintClass} mt-3`}>{t("rss.pauseHistory.idle")}</p>}
            {busy && (
                <p role="status" className={`${hintClass} mt-3`}>
                    {t("rss.pauseHistory.loading")}
                </p>
            )}
            {failed && (
                <p role="alert" className="mt-3 text-sm text-[var(--color-error)]">
                    {t("rss.pauseHistory.failed")}
                </p>
            )}
            {actions !== null && (
                <div className="mt-4 space-y-3">
                    {!busy && (
                        <p role="status" className={hintClass}>
                            {t(
                                actions.length
                                    ? "rss.pauseHistory.loaded"
                                    : "rss.pauseHistory.empty",
                            )}
                        </p>
                    )}
                    {actions.length > 0 && (
                        <ol aria-label={t("rss.pauseHistory.records")} className="space-y-3">
                            {actions.map((record) => (
                                <li
                                    key={record.id}
                                    className="min-w-0 rounded-xl border border-[var(--color-border)] p-4"
                                >
                                    <dl className="grid min-w-0 gap-3 text-sm sm:grid-cols-2">
                                        <div className="min-w-0">
                                            <dt className={hintClass}>
                                                {t("rss.pauseHistory.localId")}
                                            </dt>
                                            <dd className="break-all">{record.id}</dd>
                                        </div>
                                        <div className="min-w-0">
                                            <dt className={hintClass}>
                                                {t("rss.pauseHistory.remoteTaskId")}
                                            </dt>
                                            <dd className="break-all">{record.remoteTaskId}</dd>
                                        </div>
                                        <div className="min-w-0 sm:col-span-2">
                                            <dt className={hintClass}>
                                                {t("rss.pauseHistory.result")}
                                            </dt>
                                            <dd className="break-words">
                                                {t(
                                                    `rss.pauseHistory.outcome.${record.outcome.status}`,
                                                )}
                                            </dd>
                                        </div>
                                        {record.outcome.status === "uncertain" && (
                                            <div className="min-w-0">
                                                <dt className={hintClass}>
                                                    {t("rss.pauseHistory.phaseLabel")}
                                                </dt>
                                                <dd className="break-words">
                                                    {t(
                                                        `rss.pauseHistory.phase.${record.outcome.phase}`,
                                                    )}
                                                </dd>
                                            </div>
                                        )}
                                        {(record.outcome.status === "not_attempted" ||
                                            record.outcome.status === "uncertain") && (
                                            <div className="min-w-0">
                                                <dt className={hintClass}>
                                                    {t("rss.pauseHistory.code")}
                                                </dt>
                                                <dd className="break-all">
                                                    <code>{record.outcome.code}</code>
                                                </dd>
                                            </div>
                                        )}
                                        <div className="min-w-0">
                                            <dt className={hintClass}>
                                                {t("rss.pauseHistory.createdAt")}
                                            </dt>
                                            <dd className="break-all">
                                                <time dateTime={record.createdAt}>
                                                    {record.createdAt}
                                                </time>
                                            </dd>
                                        </div>
                                        <div className="min-w-0">
                                            <dt className={hintClass}>
                                                {t("rss.pauseHistory.finishedAt")}
                                            </dt>
                                            <dd className="break-all">
                                                {record.finishedAt === null ? (
                                                    t("rss.pauseHistory.noFinishRecorded")
                                                ) : (
                                                    <time dateTime={record.finishedAt}>
                                                        {record.finishedAt}
                                                    </time>
                                                )}
                                            </dd>
                                        </div>
                                    </dl>
                                </li>
                            ))}
                        </ol>
                    )}
                </div>
            )}
        </section>
    );
}
