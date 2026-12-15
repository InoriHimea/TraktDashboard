import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, Copy, Loader2 } from "lucide-react";
import { useHistoryDuplicates, useRemoveHistoryDuplicates } from "../hooks";
import { t } from "../lib/i18n";
import { useToast } from "../lib/toast";
import { ConfirmDialog } from "../components/ui/ConfirmDialog";
import type { HistoryDuplicateEntry, HistoryDuplicateGroup } from "@trakt-dashboard/types";

const DEFAULT_WINDOW_HOURS = 72;
const MIN_WINDOW_HOURS = 1;
const MAX_WINDOW_HOURS = 24 * 30;

// 固定阈值仅统计相近事件，供人工核对；不用于认定重复、推断根因或授权删除。
const SHORT_INTERVAL_HOURS = 6;

// Primary label uses the display-language title (falling back to the original
// when untranslated); the original is surfaced as a secondary line, but only
// when it actually differs from the translation — otherwise it's just noise.
function groupTitles(group: HistoryDuplicateGroup): { primary: string; original: string | null } {
    if (group.mediaType === "episode") {
        const season = String(group.seasonNumber ?? 0).padStart(2, "0");
        const episode = String(group.episodeNumber ?? 0).padStart(2, "0");
        const showName = group.showTranslatedName ?? group.showTitle ?? "";
        const episodeTitle = group.episodeTranslatedTitle ?? group.episodeTitle;
        const primary = `${showName} S${season}E${episode}${
            episodeTitle ? ` · ${episodeTitle}` : ""
        }`;

        const showOriginal =
            group.showTranslatedName && group.showTranslatedName !== group.showTitle
                ? group.showTitle
                : null;
        const episodeOriginal =
            group.episodeTranslatedTitle && group.episodeTranslatedTitle !== group.episodeTitle
                ? group.episodeTitle
                : null;
        const originalParts = [showOriginal, episodeOriginal].filter(
            (v): v is string => v !== null,
        );
        return { primary, original: originalParts.length > 0 ? originalParts.join(" · ") : null };
    }
    return { primary: group.movieTitle ?? "", original: null };
}

function validGapFromPrevious(
    entry: HistoryDuplicateEntry,
    previous: HistoryDuplicateEntry | undefined,
): number | null {
    const gap = entry.gapFromPreviousHours;
    if (!previous || gap === null || !Number.isFinite(gap) || gap < 0) return null;
    const previousTime = Date.parse(previous.watchedAt);
    const currentTime = Date.parse(entry.watchedAt);
    if (
        !Number.isFinite(previousTime) ||
        !Number.isFinite(currentTime) ||
        currentTime < previousTime
    ) {
        return null;
    }
    return gap;
}

// 只读的名义时长估算提示，不代表真实播放区间相交或重复；接壤不计入。
function isGapShorterThanRuntime(gap: number | null, runtime: number | null): boolean {
    return (
        gap !== null &&
        runtime !== null &&
        Number.isFinite(runtime) &&
        runtime > 0 &&
        gap * 60 < runtime
    );
}

function formatGap(hours: number): string {
    if (hours < 24) return t("historyDuplicates.gapHours", { hours: Math.round(hours) });
    return t("historyDuplicates.gapDays", { days: Math.round(hours / 24) });
}

export default function HistoryDuplicatesPage() {
    const [windowHours, setWindowHours] = useState(DEFAULT_WINDOW_HOURS);
    const { data, isLoading, isError } = useHistoryDuplicates(windowHours);
    const removeDuplicates = useRemoveHistoryDuplicates();
    const { toast } = useToast();
    // 候选标记不是删除授权；只有用户显式勾选后才形成选择。
    const [selected, setSelected] = useState<Set<number>>(() => new Set());
    const [confirming, setConfirming] = useState(false);
    const activeConfirmation = useRef({ data, windowHours, selected, confirming });

    // 退场子树可能保留旧 onConfirm 闭包；按最新已提交的确认状态、数据、窗口和选择授权。
    // 在布局阶段更新，避免关闭动画期间仍能用上一轮回调提交旧 ID。
    useLayoutEffect(() => {
        activeConfirmation.current = { data, windowHours, selected, confirming };
    }, [data, windowHours, selected, confirming]);

    const groups = useMemo(() => data?.groups ?? [], [data]);

    // 在渲染提交前同步作废旧选择与确认，窗口切换时即使仍收到旧 data 也不能沿用。
    // 同一窗口、同一 data 的普通重渲染保留用户已显式作出的选择。
    const [selectionScope, setSelectionScope] = useState({ data, windowHours });
    if (data !== selectionScope.data || windowHours !== selectionScope.windowHours) {
        setSelectionScope({ data, windowHours });
        setSelected(new Set());
        setConfirming(false);
    }

    const candidateCount = useMemo(() => {
        let count = 0;
        for (const group of groups) for (const entry of group.entries) if (entry.suggested) count++;
        return count;
    }, [groups]);

    const shortIntervalGroupCount = useMemo(() => {
        let count = 0;
        for (const group of groups) {
            const hasShortGap = group.entries.some((entry, index) => {
                const gap = validGapFromPrevious(entry, group.entries[index - 1]);
                return gap !== null && gap < SHORT_INTERVAL_HOURS;
            });
            if (hasShortGap) count++;
        }
        return count;
    }, [groups]);

    function toggle(id: number) {
        setSelected((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    }

    function selectAll() {
        const all = new Set<number>();
        for (const group of groups) for (const entry of group.entries) all.add(entry.id);
        setSelected(all);
    }

    function deselectAll() {
        setSelected(new Set());
    }

    async function handleConfirmDelete() {
        const authorization = activeConfirmation.current;
        if (
            !authorization.confirming ||
            authorization.data !== data ||
            authorization.windowHours !== windowHours ||
            authorization.selected !== selected
        ) {
            return;
        }
        // 提交时再次限定为当前响应中的显式选择，避免旧 ID 或空选择进入删除请求。
        const ids = groups.flatMap((group) =>
            group.entries.filter((entry) => selected.has(entry.id)).map((entry) => entry.id),
        );
        if (ids.length === 0 || data?.windowHours !== windowHours) {
            setConfirming(false);
            return;
        }
        try {
            const res = await removeDuplicates.mutateAsync(ids);
            setConfirming(false);
            toast(t("historyDuplicates.deleteSuccess", { deleted: res.deleted }), "success");
        } catch (e) {
            setConfirming(false);
            toast(e instanceof Error ? e.message : t("historyDuplicates.deleteFailed"), "error");
        }
    }

    return (
        <div className="min-h-[calc(100svh-var(--app-nav-height))] bg-[var(--color-bg)] text-[var(--color-text)]">
            <div className="app-container py-8 pb-28">
                {/* Header */}
                <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
                    <div className="flex items-center gap-2.5">
                        <Link
                            to="/history"
                            className="flex size-8 items-center justify-center rounded-lg border border-[var(--color-border)] text-[var(--color-text-muted)] transition-colors hover:text-[var(--color-text)]"
                            title={t("common.back")}
                        >
                            <ArrowLeft className="size-[15px]" />
                        </Link>
                        <div className="flex size-8 items-center justify-center rounded-lg border border-[var(--action-cyan-border)] bg-[var(--action-cyan-surface)] text-[var(--action-cyan-text)]">
                            <Copy className="size-[15px]" />
                        </div>
                        <h1 className="text-lg font-semibold leading-tight">
                            {t("historyDuplicates.title")}
                        </h1>
                    </div>
                    <label className="flex items-center gap-2 text-sm text-[var(--color-text-muted)]">
                        {t("historyDuplicates.windowLabel")}
                        <input
                            type="number"
                            min={MIN_WINDOW_HOURS}
                            max={MAX_WINDOW_HOURS}
                            value={windowHours}
                            onChange={(e) => {
                                const v = Number(e.target.value);
                                if (Number.isFinite(v)) {
                                    setWindowHours(
                                        Math.min(
                                            Math.max(Math.round(v), MIN_WINDOW_HOURS),
                                            MAX_WINDOW_HOURS,
                                        ),
                                    );
                                }
                            }}
                            className="w-20 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1.5 text-sm text-[var(--color-text)]"
                        />
                    </label>
                </div>

                <div className="mb-6 space-y-1 text-xs leading-relaxed text-[var(--color-text-muted)]">
                    <p>{t("historyDuplicates.candidateHint")}</p>
                    <p>{t("historyDuplicates.reviewHint")}</p>
                </div>

                {isLoading && (
                    <div className="flex items-center justify-center py-16">
                        <Loader2 className="h-6 w-6 animate-spin text-[var(--color-text-muted)]" />
                    </div>
                )}

                {!isLoading && isError && (
                    <p className="py-16 text-center text-sm text-[var(--color-text-muted)]">
                        {t("historyDuplicates.loadFailed")}
                    </p>
                )}

                {!isLoading && !isError && groups.length === 0 && (
                    <div className="py-16 text-center">
                        <p className="mb-1 text-sm font-semibold">{t("historyDuplicates.empty")}</p>
                        <p className="text-xs text-[var(--color-text-muted)]">
                            {t("historyDuplicates.emptyHint")}
                        </p>
                    </div>
                )}

                {!isLoading && !isError && groups.length > 0 && (
                    <>
                        <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--color-text-muted)]">
                            <span>
                                {t("historyDuplicates.summaryGroups", { count: groups.length })}
                            </span>
                            <span>
                                {t("historyDuplicates.summarySuggested", { count: candidateCount })}
                            </span>
                            {shortIntervalGroupCount > 0 && (
                                <span>
                                    {t("historyDuplicates.summaryShortBursts", {
                                        count: shortIntervalGroupCount,
                                        hours: SHORT_INTERVAL_HOURS,
                                    })}
                                </span>
                            )}
                        </div>

                        <div className="mb-3 flex gap-2">
                            <button
                                type="button"
                                onClick={selectAll}
                                className="rounded-lg border border-[var(--color-border)] px-3 py-1.5 text-xs text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                            >
                                {t("historyDuplicates.selectAll")}
                            </button>
                            <button
                                type="button"
                                onClick={deselectAll}
                                className="rounded-lg border border-[var(--color-border)] px-3 py-1.5 text-xs text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                            >
                                {t("historyDuplicates.deselectAll")}
                            </button>
                        </div>

                        <div className="flex flex-col gap-4">
                            {groups.map((group, gi) => {
                                const { primary, original } = groupTitles(group);
                                return (
                                    <div
                                        key={gi}
                                        className="rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface)] p-4"
                                    >
                                        <div className="mb-3">
                                            <p className="text-sm font-semibold">{primary}</p>
                                            {original && (
                                                <p className="mt-0.5 text-xs text-[var(--color-text-muted)]">
                                                    {original}
                                                </p>
                                            )}
                                        </div>
                                        <div className="flex flex-col gap-2">
                                            {group.entries.map((entry, index) => {
                                                const eventTime = Date.parse(entry.watchedAt);
                                                const gap = validGapFromPrevious(
                                                    entry,
                                                    group.entries[index - 1],
                                                );
                                                return (
                                                    <label
                                                        key={entry.id}
                                                        className="flex flex-wrap items-center gap-3 text-sm"
                                                    >
                                                        <input
                                                            type="checkbox"
                                                            checked={selected.has(entry.id)}
                                                            onChange={() => toggle(entry.id)}
                                                        />
                                                        <span className="tabular-nums">
                                                            {Number.isFinite(eventTime)
                                                                ? new Date(
                                                                      eventTime,
                                                                  ).toLocaleString()
                                                                : t(
                                                                      "historyDuplicates.eventTimeUnknown",
                                                                  )}
                                                        </span>
                                                        {gap !== null && (
                                                            <span className="text-xs text-[var(--color-text-muted)]">
                                                                {formatGap(gap)}
                                                            </span>
                                                        )}
                                                        {isGapShorterThanRuntime(
                                                            gap,
                                                            group.runtime,
                                                        ) && (
                                                            <span className="text-xs text-[var(--color-text-muted)]">
                                                                {t(
                                                                    "historyDuplicates.overlapsPrevious",
                                                                )}
                                                            </span>
                                                        )}
                                                    </label>
                                                );
                                            })}
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    </>
                )}
            </div>

            {selected.size > 0 && (
                <div className="fixed inset-x-0 bottom-0 z-40 flex justify-center border-t border-[var(--color-border)] bg-[var(--color-surface)] py-3">
                    <button
                        type="button"
                        onClick={() => setConfirming(true)}
                        className="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-500"
                    >
                        {t("historyDuplicates.deleteSelected", { count: selected.size })}
                    </button>
                </div>
            )}

            <ConfirmDialog
                isOpen={confirming}
                title={t("historyDuplicates.confirmTitle")}
                description={t("historyDuplicates.confirmDesc", { count: selected.size })}
                confirmColor="rose"
                isLoading={removeDuplicates.isPending}
                onConfirm={handleConfirmDelete}
                onCancel={() => setConfirming(false)}
            />
        </div>
    );
}
