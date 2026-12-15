import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { RssConnection, RssManualPausePreview } from "@trakt-dashboard/types";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import {
    readManualPauseAvailability,
    readManualPausePreview,
    readManualPauseResult,
    type ManualPauseNotice,
} from "../lib/rss-manual-pause";
import { Button } from "./ui/Button";

const hintClass = "text-sm leading-relaxed text-[var(--color-text-secondary)]";
const buttonClass =
    "h-auto min-h-11 w-full whitespace-normal py-2.5 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-accent)] sm:w-auto";
type Phase = "availability" | "preview" | "confirm";
type Preview = { value: RssManualPausePreview; binding: string; taskText: string };
function fresh(value: RssManualPausePreview) {
    const now = Date.now();
    return (
        value.expiresAt !== null &&
        now >= Date.parse(value.observedAt) &&
        now < Date.parse(value.expiresAt)
    );
}

export function RssManualPause({
    connection,
    connectionRefreshing = false,
}: {
    connection?: RssConnection;
    connectionRefreshing?: boolean;
}) {
    const id = useId();
    const [availability, setAvailability] = useState<boolean | null>(null);
    const [taskText, setTaskText] = useState("");
    const [preview, setPreview] = useState<Preview | null>(null);
    const [wholeTask, setWholeTask] = useState(false);
    const [scheduler, setScheduler] = useState(false);
    const [busy, setBusy] = useState<Phase | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [invalidTask, setInvalidTask] = useState(false);
    const [notice, setNotice] = useState<ManualPauseNotice | null>(null);
    const [blocked, setBlocked] = useState(false);
    const sequence = useRef(0);
    const phase = useRef<Phase | null>(null);
    const mounted = useRef(true);
    const inputRef = useRef<HTMLInputElement>(null);
    const summaryRef = useRef<HTMLHeadingElement>(null);
    const feedbackRef = useRef<HTMLDivElement>(null);
    const binding = JSON.stringify([
        connection?.origin,
        connection?.revision,
        connection?.hasSessionCookie,
    ]);
    const previousBinding = useRef(binding);
    const resetPreview = useCallback(() => {
        setPreview(null);
        setWholeTask(false);
        setScheduler(false);
    }, []);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            sequence.current++;
        };
    }, []);
    useEffect(() => {
        const changed = previousBinding.current !== binding;
        previousBinding.current = binding;
        if (!changed && !connectionRefreshing) return;
        sequence.current++;
        resetPreview();
        if (changed && !blocked) setNotice(null);
        if (phase.current === "confirm") {
            setBlocked(true);
            setError("uncertain");
        } else if (preview || phase.current === "preview") {
            setError("connectionChanged");
        }
    }, [binding, connectionRefreshing, resetPreview, preview, blocked]);

    const currentPreview =
        preview?.binding === binding && preview.taskText === taskText && !connectionRefreshing
            ? preview.value
            : null;
    useEffect(() => {
        if (currentPreview) summaryRef.current?.focus();
        if (!currentPreview?.confirmation || !currentPreview.expiresAt) return;
        const timer = window.setTimeout(
            () => {
                // A dispatched command must still be allowed to finish and report its readback.
                if (phase.current === "confirm") return;
                sequence.current++;
                resetPreview();
                setError("expired");
            },
            Math.max(0, Date.parse(currentPreview.expiresAt) - Date.now()),
        );
        return () => window.clearTimeout(timer);
    }, [currentPreview, resetPreview]);
    useEffect(() => {
        if (invalidTask) inputRef.current?.focus();
        else if (notice || error) feedbackRef.current?.focus();
    }, [notice, error, invalidTask]);

    const configured = Boolean(
        connection?.origin &&
        connection.hasSessionCookie &&
        Number.isInteger(connection.revision) &&
        connection.revision >= 0 &&
        connection.revision <= 2_147_483_647,
    );
    const canPreview =
        availability === true && configured && !connectionRefreshing && !blocked && !busy;
    const canConfirm =
        canPreview &&
        currentPreview?.enabled === true &&
        Boolean(currentPreview.confirmation) &&
        fresh(currentPreview) &&
        wholeTask &&
        scheduler;

    function begin(next: Phase) {
        if (phase.current || blocked) return null;
        phase.current = next;
        const request = ++sequence.current;
        setBusy(next);
        setError(null);
        setNotice(null);
        setInvalidTask(false);
        resetPreview();
        return request;
    }
    function end() {
        phase.current = null;
        if (mounted.current) setBusy(null);
    }
    async function loadAvailability() {
        const request = begin("availability");
        if (request === null) return;
        setAvailability(null);
        try {
            const enabled = readManualPauseAvailability(await api.rss.getManualPauseAvailability());
            if (mounted.current && request === sequence.current) setAvailability(enabled);
        } catch {
            if (mounted.current && request === sequence.current) setError("availabilityFailed");
        } finally {
            end();
        }
    }
    async function loadPreview() {
        if (!canPreview || !connection) return;
        const taskId = Number(taskText);
        if (!/^[1-9]\d{0,9}$/.test(taskText) || taskId > 2_147_483_647) {
            resetPreview();
            setInvalidTask(true);
            return;
        }
        const request = begin("preview");
        if (request === null) return;
        try {
            const value = readManualPausePreview(
                await api.rss.previewManualPause({
                    taskId,
                    expectedConnectionRevision: connection.revision,
                }),
                taskId,
                connection.revision,
            );
            if (!mounted.current || request !== sequence.current) return;
            if (value.enabled && !fresh(value)) {
                setError("expired");
                return;
            }
            setPreview({ value, binding, taskText });
        } catch {
            if (mounted.current && request === sequence.current) setError("previewFailed");
        } finally {
            end();
        }
    }
    async function confirm() {
        if (phase.current || !currentPreview?.confirmation) return;
        if (!fresh(currentPreview)) {
            resetPreview();
            setError("expired");
            return;
        }
        if (!canConfirm) return;
        const confirmation = currentPreview.confirmation;
        const request = begin("confirm");
        if (request === null) return;
        try {
            const result = readManualPauseResult(
                await api.rss.confirmManualPause({
                    confirmation,
                    confirmWholeTask: true,
                    acceptGlobalSchedulerRebuild: true,
                }),
            );
            if (!mounted.current || request !== sequence.current) return;
            setNotice(result);
            setBlocked(result.blocked);
        } catch {
            if (!mounted.current || request !== sequence.current) return;
            setBlocked(true);
            setError("uncertain");
        } finally {
            end();
        }
    }

    return (
        <section
            id="rss-manualPause"
            aria-labelledby={`${id}-title`}
            aria-busy={busy !== null}
            className="min-w-0 scroll-mt-24 rounded-2xl border border-[var(--color-border-subtle)] bg-[var(--color-surface)] p-4 sm:p-6"
        >
            <h2 id={`${id}-title`} className="text-lg font-semibold">
                {t("rss.manualPause.title")}
            </h2>
            <p className={`${hintClass} mb-5 mt-1`}>{t("rss.manualPause.boundary")}</p>
            <Button
                type="button"
                variant="secondary"
                className={buttonClass}
                disabled={busy !== null || blocked}
                loading={busy === "availability"}
                onClick={() => void loadAvailability()}
            >
                {t("rss.manualPause.checkAvailability")}
            </Button>
            <p className={`${hintClass} mt-3`}>
                {t(
                    availability === null
                        ? "rss.manualPause.unchecked"
                        : availability
                          ? "rss.manualPause.available"
                          : "rss.manualPause.disabled",
                )}
            </p>
            {!configured && (
                <p className={`${hintClass} mt-2`}>{t("rss.manualPause.connectionRequired")}</p>
            )}
            <div className="mt-4 space-y-3">
                <label htmlFor={`${id}-task`} className="block text-sm font-medium">
                    {t("rss.manualPause.taskId")}
                </label>
                <input
                    ref={inputRef}
                    id={`${id}-task`}
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    maxLength={10}
                    value={taskText}
                    disabled={!canPreview}
                    aria-invalid={invalidTask}
                    aria-describedby={`${id}-task-hint${invalidTask ? ` ${id}-task-error` : ""}`}
                    className="min-h-11 w-full min-w-0 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] px-3 py-2.5 text-base text-[var(--color-text)] focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-accent)] disabled:opacity-50 sm:max-w-xs"
                    onChange={(event) => {
                        if (phase.current) return;
                        sequence.current++;
                        setTaskText(event.target.value);
                        resetPreview();
                        setNotice(null);
                        setError(null);
                        setInvalidTask(false);
                    }}
                />
                <p id={`${id}-task-hint`} className={hintClass}>
                    {t("rss.manualPause.taskHint")}
                </p>
                {invalidTask && (
                    <p
                        id={`${id}-task-error`}
                        role="alert"
                        className="text-sm text-[var(--color-error)]"
                    >
                        {t("rss.manualPause.invalidTask")}
                    </p>
                )}
                <Button
                    type="button"
                    variant="secondary"
                    className={buttonClass}
                    disabled={!canPreview}
                    loading={busy === "preview"}
                    onClick={() => void loadPreview()}
                >
                    {t("rss.manualPause.preview")}
                </Button>
            </div>
            {busy && (
                <p role="status" className={`${hintClass} mt-3`}>
                    {t(`rss.manualPause.busy.${busy}`)}
                </p>
            )}
            {currentPreview && (
                <div className="mt-5 space-y-4 rounded-xl border border-[var(--color-border)] p-4">
                    <h3 ref={summaryRef} tabIndex={-1} className="text-base font-semibold">
                        {t("rss.manualPause.previewTitle", { id: currentPreview.taskId })}
                    </h3>
                    <dl className="grid min-w-0 gap-3 text-sm sm:grid-cols-2">
                        <div className="min-w-0">
                            <dt className={hintClass}>{t("rss.manualPause.savedConnection")}</dt>
                            <dd className="break-all">{connection?.origin}</dd>
                        </div>
                        <div>
                            <dt className={hintClass}>{t("rss.manualPause.state")}</dt>
                            <dd>
                                {t(
                                    currentPreview.enabled
                                        ? "rss.manualPause.enabledState"
                                        : "rss.manualPause.disabledState",
                                )}
                            </dd>
                        </div>
                        <div className="min-w-0">
                            <dt className={hintClass}>{t("rss.manualPause.observedAt")}</dt>
                            <dd className="break-all">
                                <time dateTime={currentPreview.observedAt}>
                                    {currentPreview.observedAt}
                                </time>
                            </dd>
                        </div>
                        {currentPreview.expiresAt && (
                            <div className="min-w-0">
                                <dt className={hintClass}>{t("rss.manualPause.expiresAt")}</dt>
                                <dd className="break-all">
                                    <time dateTime={currentPreview.expiresAt}>
                                        {currentPreview.expiresAt}
                                    </time>
                                </dd>
                            </div>
                        )}
                    </dl>
                    {!currentPreview.enabled && (
                        <p role="status" className={hintClass}>
                            {t("rss.manualPause.alreadyDisabled")}
                        </p>
                    )}
                    {currentPreview.enabled && (
                        <fieldset disabled={busy !== null || blocked} className="space-y-3">
                            <legend className="mb-2 text-sm font-semibold">
                                {t("rss.manualPause.confirmationTitle")}
                            </legend>
                            <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border border-[var(--color-border)] p-3 text-sm leading-relaxed">
                                <input
                                    type="checkbox"
                                    checked={wholeTask}
                                    onChange={(event) => setWholeTask(event.target.checked)}
                                    className="mt-1 h-5 w-5 shrink-0 accent-[var(--color-accent)]"
                                />
                                <span>
                                    {t("rss.manualPause.confirmWholeTask", {
                                        id: currentPreview.taskId,
                                    })}
                                </span>
                            </label>
                            <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border border-[var(--color-border)] p-3 text-sm leading-relaxed">
                                <input
                                    type="checkbox"
                                    checked={scheduler}
                                    onChange={(event) => setScheduler(event.target.checked)}
                                    className="mt-1 h-5 w-5 shrink-0 accent-[var(--color-accent)]"
                                />
                                <span>{t("rss.manualPause.confirmScheduler")}</span>
                            </label>
                            <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap">
                                <Button
                                    type="button"
                                    variant="danger"
                                    className={buttonClass}
                                    disabled={!canConfirm}
                                    onClick={() => void confirm()}
                                >
                                    {t("rss.manualPause.confirm")}
                                </Button>
                                <Button
                                    type="button"
                                    variant="secondary"
                                    className={buttonClass}
                                    disabled={busy !== null}
                                    onClick={() => {
                                        if (phase.current) return;
                                        sequence.current++;
                                        resetPreview();
                                        inputRef.current?.focus();
                                    }}
                                >
                                    {t("rss.cancel")}
                                </Button>
                            </div>
                        </fieldset>
                    )}
                </div>
            )}
            {(error || notice) && (
                <div
                    ref={feedbackRef}
                    tabIndex={-1}
                    role={error || notice?.blocked ? "alert" : "status"}
                    className="mt-4 space-y-2 rounded-lg border border-[var(--color-border)] p-4 text-sm leading-relaxed"
                >
                    {error && <p>{t(`rss.manualPause.${error}`)}</p>}
                    {notice?.historical && (
                        <p className="font-semibold">{t("rss.manualPause.historical")}</p>
                    )}
                    {notice && <p>{t(`rss.manualPause.result.${notice.kind}`)}</p>}
                    <a
                        href="#rss-pause-history"
                        className="inline-flex min-h-11 items-center text-[var(--color-accent)] underline underline-offset-4 focus-visible:outline-solid focus-visible:outline-2"
                    >
                        {t("rss.manualPause.history")}
                    </a>
                </div>
            )}
        </section>
    );
}
