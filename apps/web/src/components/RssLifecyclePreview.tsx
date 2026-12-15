import { useMutation } from "@tanstack/react-query";
import { Button } from "./ui/Button";
import { api } from "../lib/api";
import { t } from "../lib/i18n";

export function RssLifecyclePreview({ draftId }: { draftId: number }) {
    const preview = useMutation({
        mutationFn: () => api.rss.previewLifecycle(draftId),
        retry: false,
        gcTime: 0,
    });
    const result = preview.isSuccess ? preview.data.data : null;
    return (
        <section
            className="min-w-0 space-y-3 rounded-lg border border-[var(--color-border)] p-3"
            aria-label={t("rss.lifecycle.title")}
        >
            <h4 className="text-sm font-semibold">{t("rss.lifecycle.title")}</h4>
            <p className="text-xs leading-relaxed text-[var(--color-text-muted)]">
                {t("rss.lifecycle.boundary")}
            </p>
            <Button
                type="button"
                variant="secondary"
                size="sm"
                loading={preview.isPending}
                disabled={preview.isPending}
                onClick={() => preview.mutate()}
            >
                {t("rss.lifecycle.preview")}
            </Button>
            {preview.isPending && (
                <p role="status" className="text-xs">
                    {t("rss.loading")}
                </p>
            )}
            {preview.isError && (
                <p role="alert" className="text-sm text-[var(--color-error)]">
                    {t("rss.lifecycle.failed")}
                </p>
            )}
            {result && (
                <div className="space-y-3" aria-live="polite">
                    <p role="status" className="text-sm font-semibold">
                        {t(`rss.lifecycle.decision.${result.decision}`)}
                    </p>
                    <p className="text-xs leading-relaxed text-[var(--color-text-secondary)]">
                        {t("rss.lifecycle.unverified")}
                    </p>
                    {result.reasons.length > 0 && (
                        <ul
                            className="list-inside list-disc space-y-1 text-xs"
                            aria-label={t("rss.lifecycle.reasons")}
                        >
                            {result.reasons.map((reason) => (
                                <li key={reason}>{t(`rss.lifecycle.reason.${reason}`)}</li>
                            ))}
                        </ul>
                    )}
                    <p className="text-xs">
                        {t("rss.lifecycle.coverage", {
                            expected: result.evidence.expectedEpisodes ?? "—",
                            known: result.evidence.knownEpisodes,
                            aired: result.evidence.airedEpisodes,
                            watched: result.evidence.watchedEpisodes,
                        })}
                    </p>
                    <dl className="grid min-w-0 gap-3 text-xs sm:grid-cols-2">
                        {(
                            [
                                ["evaluatedAt", result.evaluatedAt],
                                ["lastAirDate", result.evidence.lastAirDate],
                                ["bufferUntil", result.evidence.bufferUntil],
                                ["resetAt", result.evidence.resetAt],
                                ["lastSyncAt", result.evidence.lastSyncAt],
                                ["metadataUpdatedAt", result.evidence.metadataUpdatedAt],
                            ] as const
                        ).map(([label, value]) => (
                            <div key={label} className="min-w-0">
                                <dt className="text-[var(--color-text-muted)]">
                                    {t(`rss.lifecycle.${label}`)}
                                </dt>
                                <dd className="mt-1 break-words">
                                    {value ? (
                                        <time dateTime={value}>{value}</time>
                                    ) : (
                                        t("rss.lifecycle.unknown")
                                    )}
                                </dd>
                            </div>
                        ))}
                    </dl>
                    <p className="text-xs leading-relaxed text-[var(--color-text-muted)]">
                        {t("rss.lifecycle.bufferHint")}
                    </p>
                </div>
            )}
        </section>
    );
}
