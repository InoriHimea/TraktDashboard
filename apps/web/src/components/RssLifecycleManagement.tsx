import { useId, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import type { RssLifecyclePolicy, RssLifecyclePolicyInput } from "@trakt-dashboard/types";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { Button } from "./ui/Button";

function PolicyForm({
    policy,
    busy,
    onSave,
}: {
    policy: RssLifecyclePolicy;
    busy: boolean;
    onSave: (input: RssLifecyclePolicyInput) => void;
}) {
    const id = useId();
    const [enabled, setEnabled] = useState(policy.enabled);
    const [interval, setInterval] = useState(String(policy.intervalMinutes));
    const minutes = Number(interval);
    const valid = Number.isInteger(minutes) && minutes >= 5 && minutes <= 1440;
    return (
        <form
            className="space-y-3"
            onSubmit={(event) => {
                event.preventDefault();
                if (valid && !busy)
                    onSave({
                        enabled,
                        intervalMinutes: minutes,
                        expectedRevision: policy.revision,
                    });
            }}
        >
            <label className="flex min-h-11 items-center gap-2 text-sm">
                <input
                    type="checkbox"
                    checked={enabled}
                    disabled={busy}
                    onChange={(event) => setEnabled(event.target.checked)}
                />
                {t("rss.management.enabled")}
            </label>
            <div className="space-y-1">
                <label htmlFor={id} className="block text-xs">
                    {t("rss.management.interval")}
                </label>
                <input
                    id={id}
                    type="number"
                    min={5}
                    max={1440}
                    step={1}
                    value={interval}
                    disabled={busy}
                    onChange={(event) => setInterval(event.target.value)}
                    className="w-full min-w-0 rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm"
                />
            </div>
            {!valid && (
                <p role="alert" className="text-xs">
                    {t("rss.management.invalidInterval")}
                </p>
            )}
            <Button type="submit" variant="secondary" size="sm" disabled={busy || !valid}>
                {t("rss.management.save")}
            </Button>
        </form>
    );
}

export function RssLifecycleManagement({ draftId }: { draftId: number }) {
    const load = useMutation({
        mutationFn: () => api.rss.getLifecycleManagement(draftId),
        retry: false,
        gcTime: 0,
    });
    const refresh = () => load.mutate();
    const save = useMutation({
        mutationFn: (input: RssLifecyclePolicyInput) => api.rss.saveLifecyclePolicy(draftId, input),
        retry: false,
        gcTime: 0,
        onSuccess: refresh,
        onError: () => load.reset(),
    });
    const check = useMutation({
        mutationFn: () => api.rss.checkLifecycle(draftId),
        retry: false,
        gcTime: 0,
        onSuccess: refresh,
        onError: () => load.reset(),
    });
    const data = load.isSuccess ? load.data.data : null;
    const busy = load.isPending || save.isPending || check.isPending;
    return (
        <section
            className="min-w-0 space-y-3 rounded-lg border border-[var(--color-border)] p-3"
            aria-label={t("rss.management.title")}
        >
            <h4 className="text-sm font-semibold">{t("rss.management.title")}</h4>
            <p className="text-xs leading-relaxed text-[var(--color-text-muted)]">
                {t("rss.management.boundary")}
            </p>
            <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy}
                loading={load.isPending}
                onClick={() => {
                    save.reset();
                    check.reset();
                    refresh();
                }}
            >
                {t("rss.management.load")}
            </Button>
            {load.isPending && (
                <p role="status" className="text-xs">
                    {t("rss.loading")}
                </p>
            )}
            {(load.isError || save.isError || check.isError) && (
                <p role="alert" className="text-xs text-[var(--color-error)]">
                    {t("rss.management.failed")}
                </p>
            )}
            {data && (
                <div className="space-y-3">
                    <p className="text-xs">
                        {t(
                            data.policy.workerEnabled
                                ? "rss.management.workerConfigured"
                                : "rss.management.workerOff",
                        )}
                    </p>
                    <p className="text-xs">
                        {t("rss.management.revision", { revision: data.policy.revision })}
                    </p>
                    <PolicyForm
                        key={data.policy.revision}
                        policy={data.policy}
                        busy={busy}
                        onSave={(input) => {
                            check.reset();
                            save.mutate(input);
                        }}
                    />
                    <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={busy || !data.policy.enabled}
                        loading={check.isPending}
                        onClick={() => check.mutate()}
                    >
                        {t("rss.management.check")}
                    </Button>
                    {check.isSuccess && (
                        <p role="status" className="text-xs">
                            {t(`rss.management.outcome.${check.data.data.outcome}`)}
                        </p>
                    )}
                    <dl className="grid min-w-0 gap-2 text-xs sm:grid-cols-2">
                        {(
                            [
                                ["lastCheckedAt", data.policy.lastCheckedAt],
                                ["nextRunAt", data.policy.nextRunAt],
                            ] as const
                        ).map(([label, value]) => (
                            <div key={label} className="min-w-0">
                                <dt>{t(`rss.management.${label}`)}</dt>
                                <dd className="break-words">
                                    {value ? (
                                        <time dateTime={value}>{value}</time>
                                    ) : (
                                        t("rss.lifecycle.unknown")
                                    )}
                                </dd>
                            </div>
                        ))}
                    </dl>
                    <h5 className="text-xs font-semibold">{t("rss.management.history")}</h5>
                    {data.checks.length === 0 ? (
                        <p className="text-xs">{t("rss.management.empty")}</p>
                    ) : (
                        <ol className="space-y-2 text-xs" aria-label={t("rss.management.history")}>
                            {data.checks.map((record) => (
                                <li
                                    key={record.id}
                                    className="min-w-0 space-y-1 rounded border border-[var(--color-border)] p-2"
                                >
                                    <p>
                                        {t("rss.management.record", {
                                            sequence: record.sequence,
                                            revision: record.policyRevision,
                                        })}{" "}
                                        · {t(`rss.management.trigger.${record.trigger}`)}
                                    </p>
                                    <p>
                                        {t(
                                            record.decision === "error"
                                                ? "rss.management.readError"
                                                : `rss.lifecycle.decision.${record.decision}`,
                                        )}
                                    </p>
                                    <time className="block break-words" dateTime={record.createdAt}>
                                        {record.createdAt}
                                    </time>
                                    {record.preview?.reasons.map((reason) => (
                                        <p key={reason}>{t(`rss.lifecycle.reason.${reason}`)}</p>
                                    ))}
                                </li>
                            ))}
                        </ol>
                    )}
                </div>
            )}
        </section>
    );
}
