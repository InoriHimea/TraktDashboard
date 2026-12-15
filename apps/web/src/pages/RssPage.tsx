import {
    useEffect,
    useId,
    useRef,
    useState,
    type InputHTMLAttributes,
    type ReactNode,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Rss, ShieldCheck } from "lucide-react";
import type {
    RssConnection,
    RssConnectionInput,
    RssDraft,
    RssExtensionKey,
    RssPairingResult,
    RssPushInput,
    RssSource,
    RssTemplate,
} from "@trakt-dashboard/types";
import { Button } from "../components/ui/Button";
import { ConfirmDialog } from "../components/ui/ConfirmDialog";
import { RssLifecyclePreview } from "../components/RssLifecyclePreview";
import { RssLifecycleManagement } from "../components/RssLifecycleManagement";
import { RssPauseHistory } from "../components/RssPauseHistory";
import { RssManualPause } from "../components/RssManualPause";
import { api } from "../lib/api";
import { t } from "../lib/i18n";

const keys = {
    templates: ["rss", "templates"] as const,
    drafts: ["rss", "drafts"] as const,
    connection: ["rss", "connection"] as const,
    extensionKeys: ["rss", "extension-keys"] as const,
};
const inputClass =
    "w-full min-w-0 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] px-3 py-2.5 text-sm text-[var(--color-text)] outline-none focus-visible:border-[var(--color-accent)] focus-visible:ring-2 focus-visible:ring-[var(--color-accent-dim)] disabled:opacity-50";
const hintClass = "text-xs leading-relaxed text-[var(--color-text-muted)]";

function Section({
    id,
    title,
    hint,
    children,
}: {
    id: string;
    title: string;
    hint: string;
    children: ReactNode;
}) {
    return (
        <section
            id={id}
            aria-labelledby={`${id}-title`}
            className="min-w-0 scroll-mt-24 rounded-2xl border border-[var(--color-border-subtle)] bg-[var(--color-surface)] p-4 sm:p-6"
        >
            <h2 id={`${id}-title`} className="text-lg font-semibold">
                {title}
            </h2>
            <p className={`${hintClass} mb-5 mt-1`}>{hint}</p>
            {children}
        </section>
    );
}

function Field({
    label,
    hint,
    ...props
}: InputHTMLAttributes<HTMLInputElement> & {
    label: string;
    hint?: string;
}) {
    const id = useId();
    return (
        <div className="min-w-0 space-y-1.5">
            <label htmlFor={id} className="block text-sm font-medium">
                {label}
            </label>
            <input
                id={id}
                className={inputClass}
                aria-describedby={hint ? `${id}-hint` : undefined}
                {...props}
            />
            {hint && (
                <p id={`${id}-hint`} className={hintClass}>
                    {hint}
                </p>
            )}
        </div>
    );
}

function Check({
    label,
    checked,
    onChange,
    disabled = false,
}: {
    label: string;
    checked: boolean;
    onChange: (checked: boolean) => void;
    disabled?: boolean;
}) {
    return (
        <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
            <input
                type="checkbox"
                checked={checked}
                disabled={disabled}
                onChange={(event) => onChange(event.target.checked)}
                className="h-4 w-4 shrink-0 accent-[var(--color-accent)]"
            />
            <span>{label}</span>
        </label>
    );
}

function Failure({ message = t("rss.requestFailed") }: { message?: string }) {
    return (
        <p role="alert" className="my-3 text-sm text-[var(--color-error)]">
            {message}
        </p>
    );
}

function QueryState({
    loading,
    error,
    empty,
    onRetry,
    children,
}: {
    loading: boolean;
    error: boolean;
    empty: boolean;
    onRetry: () => void;
    children: ReactNode;
}) {
    if (loading)
        return (
            <p role="status" className={hintClass}>
                {t("rss.loading")}
            </p>
        );
    if (error)
        return (
            <div>
                <Failure message={t("rss.loadFailed")} />
                <Button type="button" variant="secondary" onClick={onRetry}>
                    {t("rss.retry")}
                </Button>
            </div>
        );
    if (empty) return <p className={`${hintClass} py-3`}>{t("rss.empty")}</p>;
    return children;
}

function splitList(value: string): string[] {
    return [
        ...new Set(
            value
                .split(/[\n,，]/)
                .map((item) => item.trim())
                .filter(Boolean),
        ),
    ];
}

function optionalNumber(value: string): number | undefined {
    return value.trim() ? Number(value) : undefined;
}

function draftRequestId(): string {
    if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
    // randomUUID requires a secure context; getRandomValues also works on LAN HTTP.
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function ConnectionForm({ connection, loading }: { connection?: RssConnection; loading: boolean }) {
    const qc = useQueryClient();
    const initialized = useRef(false);
    const operationInFlight = useRef(false);
    const [baseline, setBaseline] = useState<RssConnection>();
    const [origin, setOrigin] = useState("");
    const [readToken, setReadToken] = useState("");
    const [sessionCookie, setSessionCookie] = useState("");
    const [allowCreateDisabled, setAllowCreateDisabled] = useState(false);
    const [saved, setSaved] = useState(false);
    useEffect(() => {
        if (connection && !initialized.current) {
            setOrigin(connection.origin ?? "");
            setAllowCreateDisabled(connection.allowCreateDisabled);
            setBaseline(connection);
            initialized.current = true;
        }
    }, [connection]);
    const test = useMutation({ mutationFn: () => api.rss.testConnection() });
    const save = useMutation({
        gcTime: 0,
        retry: false,
        mutationFn: (input: RssConnectionInput) => api.rss.saveConnection(input),
        onSuccess: ({ data }) => {
            qc.setQueryData(keys.connection, data);
            setBaseline(data);
            setOrigin(data.origin ?? "");
            setAllowCreateDisabled(data.allowCreateDisabled);
            setSaved(true);
        },
        onSettled: () => {
            // Credentials must not remain in the mutation observer after submission.
            setReadToken("");
            setSessionCookie("");
            operationInFlight.current = false;
            save.reset();
        },
        onError: () => setSaveFailed(true),
    });
    const [saveFailed, setSaveFailed] = useState(false);
    const reload = useMutation({
        retry: false,
        mutationFn: () => api.rss.getConnection(),
        onMutate: () => {
            setReadToken("");
            setSessionCookie("");
            setSaved(false);
            test.reset();
        },
        onSuccess: ({ data }) => {
            qc.setQueryData(keys.connection, data);
            setBaseline(data);
            setOrigin(data.origin ?? "");
            setAllowCreateDisabled(data.allowCreateDisabled);
            setSaveFailed(false);
        },
        onSettled: () => {
            operationInFlight.current = false;
        },
    });
    const dirty =
        origin.trim() !== (baseline?.origin ?? "") ||
        !!readToken ||
        !!sessionCookie ||
        allowCreateDisabled !== (baseline?.allowCreateDisabled ?? false) ||
        connection?.revision !== baseline?.revision;
    function changed() {
        setSaved(false);
        test.reset();
    }
    return (
        <form
            className="space-y-4"
            onSubmit={(event) => {
                event.preventDefault();
                if (
                    !connection ||
                    !baseline ||
                    operationInFlight.current ||
                    save.isPending ||
                    saveFailed ||
                    reload.isPending
                )
                    return;
                const input: RssConnectionInput = {
                    origin: origin.trim(),
                    allowCreateDisabled,
                    expectedRevision: baseline.revision,
                };
                if (readToken.trim()) input.readToken = readToken.trim();
                if (sessionCookie.trim()) input.sessionCookie = sessionCookie.trim();
                setReadToken("");
                setSessionCookie("");
                setSaveFailed(false);
                setSaved(false);
                test.reset();
                operationInFlight.current = true;
                save.mutate(input);
            }}
        >
            <fieldset
                disabled={loading || !connection || !baseline || save.isPending || reload.isPending}
                className="min-w-0 space-y-4"
            >
                <Field
                    label={t("rss.origin")}
                    type="url"
                    required
                    value={origin}
                    placeholder="https://nas.example"
                    onChange={(event) => {
                        changed();
                        setOrigin(event.target.value);
                    }}
                    hint={t("rss.originHint")}
                />
                <div className="grid gap-4 sm:grid-cols-2">
                    <Field
                        label={t("rss.readToken")}
                        type="password"
                        autoComplete="new-password"
                        value={readToken}
                        onChange={(event) => {
                            changed();
                            setReadToken(event.target.value);
                        }}
                        placeholder={
                            baseline?.hasReadToken ? t("rss.secretStored") : t("rss.secretEmpty")
                        }
                    />
                    <Field
                        label={t("rss.sessionCookie")}
                        type="password"
                        autoComplete="new-password"
                        value={sessionCookie}
                        onChange={(event) => {
                            changed();
                            setSessionCookie(event.target.value);
                        }}
                        placeholder={
                            baseline?.hasSessionCookie
                                ? t("rss.secretStored")
                                : t("rss.secretEmpty")
                        }
                    />
                </div>
                <p className={hintClass}>{t("rss.secretHint")}</p>
                <Check
                    label={t("rss.allowCreateDisabled")}
                    checked={allowCreateDisabled}
                    onChange={(checked) => {
                        changed();
                        setAllowCreateDisabled(checked);
                    }}
                />
                <p className={hintClass}>{t("rss.allowCreateHint")}</p>
                <div className="flex flex-wrap gap-3">
                    <Button type="submit" loading={save.isPending} disabled={saveFailed}>
                        {t("rss.saveConnection")}
                    </Button>
                    <Button
                        type="button"
                        variant="secondary"
                        loading={test.isPending}
                        disabled={!baseline?.origin || dirty || save.isPending || saveFailed}
                        onClick={() => test.mutate()}
                    >
                        {t("rss.testConnection")}
                    </Button>
                </div>
            </fieldset>
            <p className={hintClass}>{t("rss.testSavedOnly")}</p>
            {saveFailed && <Failure message={t("rss.connectionReloadRequired")} />}
            <Button
                type="button"
                variant="secondary"
                loading={reload.isPending}
                disabled={loading || save.isPending || reload.isPending}
                onClick={() => {
                    if (loading || operationInFlight.current || save.isPending || reload.isPending)
                        return;
                    operationInFlight.current = true;
                    reload.mutate();
                }}
            >
                {t("rss.reloadConnection")}
            </Button>
            {reload.isError && <Failure message={t("rss.loadFailed")} />}
            {saved && (
                <p role="status" className="text-sm text-[var(--color-watched)]">
                    {t("rss.connectionSaved")}
                </p>
            )}
            {test.isError && <Failure message={t("rss.connectionTestFailed")} />}
            {test.data && (
                <div
                    role="status"
                    className="space-y-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] p-3 text-sm"
                >
                    <p>{test.data.data.ok ? t("rss.testPassed") : t("rss.connectionTestFailed")}</p>
                    <p>{t("rss.taskCount", { count: test.data.data.tasksCount })}</p>
                    <p className="break-words">
                        {t("rss.parsers")}:{" "}
                        {test.data.data.parsers
                            .map((parser) => `${parser.name} (#${parser.id})`)
                            .join(" · ") || t("rss.empty")}
                    </p>
                </div>
            )}
            <p className={hintClass}>{t("rss.runtimeUnverified")}</p>
        </form>
    );
}

function TemplateForm() {
    const qc = useQueryClient();
    const [name, setName] = useState("");
    const [source, setSource] = useState<RssSource>("mikan");
    const [parserId, setParserId] = useState("");
    const [filterGroupId, setFilterGroupId] = useState("");
    const [downloadSettingId, setDownloadSettingId] = useState("");
    const [interval, setInterval] = useState("");
    const [proxy, setProxy] = useState(false);
    const [savePath, setSavePath] = useState("");
    const [fansub, setFansub] = useState("");
    const [language, setLanguage] = useState("");
    const [quality, setQuality] = useState("");
    const [excludeKeywords, setExcludeKeywords] = useState("");
    const [excludeBatch, setExcludeBatch] = useState(true);
    const [validationFailed, setValidationFailed] = useState(false);
    const sourceId = useId();
    const create = useMutation({
        mutationFn: api.rss.createTemplate,
        onSuccess: () => {
            setName("");
            void qc.invalidateQueries({ queryKey: keys.templates });
        },
    });
    return (
        <details className="mt-4 rounded-xl border border-[var(--color-border)] p-4">
            <summary className="min-h-8 cursor-pointer text-sm font-semibold">
                {t("rss.newTemplate")}
            </summary>
            <form
                className="mt-4 space-y-4"
                onSubmit={(event) => {
                    event.preventDefault();
                    if (create.isPending) return;
                    const input = {
                        name: name.trim(),
                        source,
                        config: {
                            parserId: Number(parserId),
                            filterGroupId: optionalNumber(filterGroupId) ?? null,
                            downloadSettingId: optionalNumber(downloadSettingId) ?? null,
                            interval: Number(interval),
                            proxy,
                            savePath: savePath.trim(),
                            fansubKeywords: splitList(fansub),
                            languageKeywords: splitList(language),
                            qualityKeywords: splitList(quality),
                            excludeKeywords: splitList(excludeKeywords),
                            excludeBatch,
                        },
                    } satisfies Pick<RssTemplate, "name" | "source" | "config">;
                    const config = input.config;
                    const positiveId = (value: number) => Number.isSafeInteger(value) && value > 0;
                    if (
                        !input.name ||
                        input.name.length > 80 ||
                        !["mikan", "kisssub"].includes(input.source) ||
                        !positiveId(config.parserId) ||
                        (config.filterGroupId !== null && !positiveId(config.filterGroupId)) ||
                        (config.downloadSettingId !== null &&
                            !positiveId(config.downloadSettingId)) ||
                        !positiveId(config.interval) ||
                        config.interval > 86400 ||
                        config.savePath.length > 512 ||
                        (config.savePath !== "" && !config.savePath.startsWith("/")) ||
                        [
                            config.fansubKeywords,
                            config.languageKeywords,
                            config.qualityKeywords,
                            config.excludeKeywords,
                        ].some(
                            (values) =>
                                values.length > 12 || values.some((value) => value.length > 80),
                        )
                    ) {
                        setValidationFailed(true);
                        return;
                    }
                    setValidationFailed(false);
                    create.mutate(input);
                }}
            >
                <fieldset disabled={create.isPending} className="min-w-0 space-y-4">
                    <div className="grid gap-4 sm:grid-cols-2">
                        <Field
                            label={t("rss.templateName")}
                            required
                            maxLength={80}
                            value={name}
                            onChange={(event) => setName(event.target.value)}
                        />
                        <div className="space-y-1.5">
                            <label htmlFor={sourceId} className="block text-sm font-medium">
                                {t("rss.source")}
                            </label>
                            <select
                                id={sourceId}
                                className={inputClass}
                                value={source}
                                onChange={(event) => setSource(event.target.value as RssSource)}
                            >
                                <option value="mikan">Mikan</option>
                                <option value="kisssub">Kisssub</option>
                            </select>
                        </div>
                        <Field
                            label={t("rss.parserId")}
                            type="number"
                            min={1}
                            step={1}
                            required
                            value={parserId}
                            onChange={(event) => setParserId(event.target.value)}
                        />
                        <Field
                            label={t("rss.filterGroupId")}
                            type="number"
                            min={1}
                            step={1}
                            value={filterGroupId}
                            onChange={(event) => setFilterGroupId(event.target.value)}
                            hint={t("rss.optionalId")}
                        />
                        <Field
                            label={t("rss.downloadSettingId")}
                            type="number"
                            min={1}
                            step={1}
                            value={downloadSettingId}
                            onChange={(event) => setDownloadSettingId(event.target.value)}
                            hint={t("rss.optionalId")}
                        />
                        <Field
                            label={t("rss.interval")}
                            type="number"
                            min={1}
                            max={86400}
                            step={1}
                            required
                            value={interval}
                            onChange={(event) => setInterval(event.target.value)}
                            hint={t("rss.intervalHint")}
                        />
                    </div>
                    <Field
                        label={t("rss.savePath")}
                        maxLength={512}
                        pattern="/.*"
                        value={savePath}
                        onChange={(event) => setSavePath(event.target.value)}
                    />
                    <div className="grid gap-4 sm:grid-cols-2">
                        <Field
                            label={t("rss.fansub")}
                            value={fansub}
                            onChange={(event) => setFansub(event.target.value)}
                            hint={t("rss.arrayHint")}
                        />
                        <Field
                            label={t("rss.language")}
                            value={language}
                            onChange={(event) => setLanguage(event.target.value)}
                            hint={t("rss.arrayHint")}
                        />
                        <Field
                            label={t("rss.quality")}
                            value={quality}
                            onChange={(event) => setQuality(event.target.value)}
                            hint={t("rss.arrayHint")}
                        />
                        <Field
                            label={t("rss.excludeKeywords")}
                            value={excludeKeywords}
                            onChange={(event) => setExcludeKeywords(event.target.value)}
                            hint={t("rss.arrayHint")}
                        />
                    </div>
                    <div className="flex flex-wrap gap-x-6">
                        <Check label={t("rss.proxy")} checked={proxy} onChange={setProxy} />
                        <Check
                            label={t("rss.excludeBatch")}
                            checked={excludeBatch}
                            onChange={setExcludeBatch}
                        />
                    </div>
                    <Button type="submit" loading={create.isPending}>
                        {t("rss.createTemplate")}
                    </Button>
                </fieldset>
                {(validationFailed || create.isError) && <Failure />}
                {!validationFailed && create.isSuccess && (
                    <p role="status" className={hintClass}>
                        {t("rss.templateCreated")}
                    </p>
                )}
            </form>
        </details>
    );
}

function DraftForm({ templates }: { templates: RssTemplate[] }) {
    const qc = useQueryClient();
    const [feedUrl, setFeedUrl] = useState("");
    const [templateId, setTemplateId] = useState("");
    const [tmdbId, setTmdbId] = useState("");
    const [title, setTitle] = useState("");
    const [aliases, setAliases] = useState("");
    const [season, setSeason] = useState("1");
    const [singleSeason, setSingleSeason] = useState(false);
    const [episodeStart, setEpisodeStart] = useState("");
    const [episodeEnd, setEpisodeEnd] = useState("");
    const [validationError, setValidationError] = useState<string | null>(null);
    // Retain the request id on retries of an unchanged draft to avoid duplicate creation.
    const pendingRequest = useRef<{ body: string; id: string } | null>(null);
    const templateSelectId = useId();
    const create = useMutation({
        mutationFn: api.rss.createDraft,
        onSuccess: ({ data }) => {
            qc.setQueryData<RssDraft[]>(keys.drafts, (current = []) => [
                data,
                ...current.filter((draft) => draft.id !== data.id),
            ]);
            void qc.invalidateQueries({ queryKey: keys.drafts });
            setFeedUrl("");
            pendingRequest.current = null;
        },
    });
    return (
        <form
            className="mb-6 space-y-4 rounded-xl border border-[var(--color-border)] p-4"
            onSubmit={(event) => {
                event.preventDefault();
                if (
                    create.isPending ||
                    !templates.some((template) => template.id === Number(templateId))
                )
                    return;
                const normalizedTitle = title.trim();
                const aliasList = splitList(aliases);
                const seasonNumber = Number(season);
                if (!normalizedTitle || normalizedTitle.length > 120) {
                    setValidationError("rss.invalidTitle");
                    return;
                }
                if (!Number.isInteger(seasonNumber) || seasonNumber < 1 || seasonNumber > 99) {
                    setValidationError("rss.invalidSeason");
                    return;
                }
                if (aliasList.length > 12 || aliasList.some((alias) => alias.length > 80)) {
                    setValidationError("rss.invalidAliases");
                    return;
                }
                const start = optionalNumber(episodeStart);
                const end = optionalNumber(episodeEnd);
                if (
                    (start === undefined) !== (end === undefined) ||
                    (start !== undefined &&
                        end !== undefined &&
                        (!Number.isSafeInteger(start) ||
                            !Number.isSafeInteger(end) ||
                            start < 1 ||
                            start > 9999 ||
                            end > 9999 ||
                            end < start ||
                            end - start + 1 > 200))
                ) {
                    setValidationError("rss.invalidRange");
                    return;
                }
                setValidationError(null);
                const input = {
                    feedUrl: feedUrl.trim(),
                    templateId: Number(templateId),
                    mode: "draft" as const,
                    binding: {
                        tmdbId: Number(tmdbId),
                        title: normalizedTitle,
                        aliases: aliasList,
                        season: seasonNumber,
                        confirmSingleSeasonFeed: singleSeason,
                        ...(start !== undefined ? { episodeStart: start } : {}),
                        ...(end !== undefined ? { episodeEnd: end } : {}),
                    },
                };
                const body = JSON.stringify(input);
                if (pendingRequest.current?.body !== body)
                    pendingRequest.current = { body, id: draftRequestId() };
                create.mutate({
                    ...input,
                    requestId: pendingRequest.current.id,
                } satisfies RssPushInput);
            }}
        >
            <h3 className="text-sm font-semibold">{t("rss.newDraft")}</h3>
            <fieldset
                disabled={create.isPending || templates.length === 0}
                className="min-w-0 space-y-4"
            >
                <Field
                    label={t("rss.feedUrl")}
                    type="url"
                    required
                    value={feedUrl}
                    onChange={(event) => setFeedUrl(event.target.value)}
                />
                <div className="grid gap-4 sm:grid-cols-2">
                    <div className="space-y-1.5">
                        <label htmlFor={templateSelectId} className="block text-sm font-medium">
                            {t("rss.template")}
                        </label>
                        <select
                            id={templateSelectId}
                            required
                            className={inputClass}
                            value={templateId}
                            onChange={(event) => setTemplateId(event.target.value)}
                        >
                            <option value="">{t("rss.selectTemplate")}</option>
                            {templates.map((template) => (
                                <option key={template.id} value={template.id}>
                                    {template.name} · {template.source}
                                </option>
                            ))}
                        </select>
                    </div>
                    <Field
                        label={t("rss.tmdbId")}
                        type="number"
                        min={1}
                        step={1}
                        required
                        value={tmdbId}
                        onChange={(event) => setTmdbId(event.target.value)}
                    />
                    <Field
                        label={t("rss.titleLabel")}
                        required
                        maxLength={120}
                        value={title}
                        onChange={(event) => {
                            setValidationError(null);
                            setTitle(event.target.value);
                        }}
                    />
                    <Field
                        label={t("rss.season")}
                        type="number"
                        min={1}
                        max={99}
                        step={1}
                        required
                        value={season}
                        onChange={(event) => {
                            setValidationError(null);
                            setSeason(event.target.value);
                        }}
                        hint={t("rss.seasonHint")}
                    />
                </div>
                <Field
                    label={t("rss.aliases")}
                    value={aliases}
                    onChange={(event) => {
                        setValidationError(null);
                        setAliases(event.target.value);
                    }}
                    hint={t("rss.aliasesHint")}
                />
                <Check
                    label={t("rss.confirmSingleSeasonFeed")}
                    checked={singleSeason}
                    onChange={setSingleSeason}
                />
                <p className={hintClass}>{t("rss.singleSeasonHint")}</p>
                <div className="grid gap-4 sm:grid-cols-2">
                    <Field
                        label={t("rss.episodeStart")}
                        type="number"
                        min={1}
                        step={1}
                        required={!!episodeEnd.trim()}
                        value={episodeStart}
                        onChange={(event) => {
                            setValidationError(null);
                            setEpisodeStart(event.target.value);
                        }}
                    />
                    <Field
                        label={t("rss.episodeEnd")}
                        type="number"
                        min={1}
                        step={1}
                        required={!!episodeStart.trim()}
                        value={episodeEnd}
                        onChange={(event) => {
                            setValidationError(null);
                            setEpisodeEnd(event.target.value);
                        }}
                    />
                </div>
                <p className={hintClass}>{t("rss.episodeBoundsHint")}</p>
                <Button type="submit" loading={create.isPending}>
                    {t("rss.createDraft")}
                </Button>
            </fieldset>
            {templates.length === 0 && <p className={hintClass}>{t("rss.templateRequired")}</p>}
            {validationError && <Failure message={t(validationError)} />}
            {create.isError && <Failure />}
            {create.isSuccess && (
                <p role="status" className={hintClass}>
                    {t("rss.draftCreated")}
                </p>
            )}
        </form>
    );
}

function DraftCard({ draft, canCreate }: { draft: RssDraft; canCreate: boolean }) {
    const qc = useQueryClient();
    const [confirm, setConfirm] = useState(false);
    const [submissionUncertain, setSubmissionUncertain] = useState(false);
    const dialogRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!confirm) return;
        const previousFocus =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
        dialogRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
        return () => previousFocus?.focus();
    }, [confirm]);
    const updateDraft = ({ data }: { data: RssDraft }) => {
        qc.setQueryData<RssDraft[]>(keys.drafts, (current = []) =>
            current.map((item) => (item.id === data.id ? data : item)),
        );
        void qc.invalidateQueries({ queryKey: keys.drafts });
    };
    const preview = useMutation({
        mutationFn: () => api.rss.previewDraft(draft.id),
        onSuccess: updateDraft,
    });
    const submit = useMutation({
        mutationFn: () => api.rss.submitDraft(draft.id),
        onSuccess: (result) => {
            updateDraft(result);
            setConfirm(false);
        },
        onError: () => {
            // A lost response does not prove that the NAS write did not happen.
            setSubmissionUncertain(true);
            setConfirm(false);
            void qc.invalidateQueries({ queryKey: keys.drafts });
        },
    });
    const editable = !submissionUncertain && (draft.status === "draft" || draft.status === "ready");
    const ready =
        draft.status === "ready" &&
        !!draft.preview &&
        draft.preview.allowed > 0 &&
        draft.preview.uncertain === 0;
    const busy = preview.isPending || submit.isPending;
    useEffect(() => {
        const dialog = dialogRef.current;
        if (!confirm || !dialog) return;
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape" && !submit.isPending) {
                event.preventDefault();
                setConfirm(false);
            }
            if (event.key !== "Tab") return;
            const buttons = dialog.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
            const first = buttons[0];
            const last = buttons[buttons.length - 1];
            if (!first || !last) {
                event.preventDefault();
                dialog.focus();
            } else if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        };
        dialog.addEventListener("keydown", handleKeyDown);
        return () => dialog.removeEventListener("keydown", handleKeyDown);
    }, [confirm, submit.isPending]);
    return (
        <article
            aria-label={t("rss.draftLabel", { id: draft.id })}
            className="min-w-0 space-y-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-2)] p-4"
        >
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                    <h3 className="break-words text-sm font-semibold">
                        {draft.binding.title} ·{" "}
                        {t("rss.seasonNumber", { season: draft.binding.season })}
                    </h3>
                    <p className={`${hintClass} mt-1`}>
                        #{draft.id} · TMDB {draft.binding.tmdbId} · {draft.source}
                    </p>
                </div>
                <span className="rounded-md border border-[var(--color-border)] px-2 py-1 text-xs">
                    {t(`rss.status.${draft.status}`)}
                </span>
            </div>
            <p className="break-all text-xs text-[var(--color-text-secondary)]">{draft.feedUrl}</p>
            {draft.binding.aliases.length > 0 && (
                <p className={hintClass}>
                    {t("rss.aliases")}: {draft.binding.aliases.join(" · ")}
                </p>
            )}
            <p className={hintClass}>
                {t("rss.confirmSingleSeasonFeed")}:{" "}
                {draft.binding.confirmSingleSeasonFeed ? t("rss.yes") : t("rss.no")}
                {(draft.binding.episodeStart !== undefined ||
                    draft.binding.episodeEnd !== undefined) &&
                    ` · ${t("rss.episodeRange", { start: draft.binding.episodeStart ?? "—", end: draft.binding.episodeEnd ?? "—" })}`}
            </p>
            {draft.remoteTaskId !== null && (
                <p className="break-all text-sm font-semibold">
                    {t("rss.remoteTaskId")}: <code>{draft.remoteTaskId}</code>
                </p>
            )}
            {(draft.status === "created-disabled" ||
                draft.status === "uncertain" ||
                draft.status === "submitting") && (
                <p className={hintClass}>
                    {t(
                        draft.status === "created-disabled"
                            ? "rss.createdDisabledHint"
                            : "rss.uncertainHint",
                    )}
                </p>
            )}
            {draft.status === "failed" && <Failure message={t("rss.draftFailed")} />}
            <RssLifecyclePreview
                key={JSON.stringify([draft.id, draft.binding, draft.status, draft.remoteTaskId])}
                draftId={draft.id}
            />
            <RssLifecycleManagement
                key={`management:${JSON.stringify([draft.id, draft.binding, draft.status, draft.remoteTaskId])}`}
                draftId={draft.id}
            />
            {draft.preview ? (
                <div className="space-y-3">
                    <p className="text-sm">
                        {t("rss.previewSummary", {
                            allowed: draft.preview.allowed,
                            rejected: draft.preview.rejected,
                            uncertain: draft.preview.uncertain,
                        })}
                    </p>
                    <ul
                        className="max-h-80 space-y-2 overflow-y-auto"
                        aria-label={t("rss.previewEntries")}
                    >
                        {draft.preview.entries.map((entry, index) => (
                            <li
                                key={`${index}-${entry.title}`}
                                className="min-w-0 rounded-lg border border-[var(--color-border-subtle)] p-3"
                            >
                                <span className="text-xs font-semibold">
                                    {t(`rss.decision.${entry.decision}`)}
                                </span>
                                <p className="mt-1 break-words text-sm">{entry.title}</p>
                                <p className={`${hintClass} mt-1 break-words`}>{entry.reason}</p>
                            </li>
                        ))}
                    </ul>
                    <div className="grid gap-3 sm:grid-cols-2">
                        <label className="min-w-0 space-y-1.5">
                            <span className="block text-xs font-medium">
                                {t("rss.includeRule")}
                            </span>
                            <textarea
                                readOnly
                                rows={3}
                                className={`${inputClass} font-mono text-xs`}
                                value={draft.preview.include}
                            />
                        </label>
                        <label className="min-w-0 space-y-1.5">
                            <span className="block text-xs font-medium">
                                {t("rss.excludeRule")}
                            </span>
                            <textarea
                                readOnly
                                rows={3}
                                className={`${inputClass} font-mono text-xs`}
                                value={draft.preview.exclude}
                            />
                        </label>
                    </div>
                    <p className={hintClass}>{t("rss.persistedRulesHint")}</p>
                </div>
            ) : (
                <p className={hintClass}>{t("rss.noPreview")}</p>
            )}
            {editable && (
                <div className="flex flex-wrap gap-3">
                    <Button
                        type="button"
                        variant="secondary"
                        loading={preview.isPending}
                        disabled={busy}
                        onClick={() => preview.mutate()}
                    >
                        {t("rss.preview")}
                    </Button>
                    <Button
                        type="button"
                        disabled={!canCreate || !ready || busy}
                        onClick={() => setConfirm(true)}
                    >
                        {t("rss.createDisabled")}
                    </Button>
                </div>
            )}
            {editable && (!canCreate || !ready) && (
                <p className={hintClass}>
                    {t(!canCreate ? "rss.createNotAllowed" : "rss.previewRequired")}
                </p>
            )}
            {preview.isError && <Failure />}
            {submit.isError && <Failure message={t("rss.submitFailed")} />}
            {confirm && (
                <div
                    ref={dialogRef}
                    role="dialog"
                    aria-modal="true"
                    aria-label={t("rss.confirmCreateTitle")}
                    tabIndex={-1}
                >
                    <ConfirmDialog
                        isOpen
                        title={t("rss.confirmCreateTitle")}
                        description={t("rss.confirmCreateDescription", {
                            title: draft.binding.title,
                            season: draft.binding.season,
                        })}
                        confirmText={t("rss.confirmCreate")}
                        cancelText={t("rss.cancel")}
                        confirmColor="amber"
                        isLoading={submit.isPending}
                        onCancel={() => {
                            if (!submit.isPending) setConfirm(false);
                        }}
                        onConfirm={() => {
                            if (canCreate && ready && !busy) submit.mutate();
                        }}
                    />
                </div>
            )}
        </article>
    );
}

function ExtensionKeys({ items }: { items: RssExtensionKey[] }) {
    const qc = useQueryClient();
    const [label, setLabel] = useState("");
    const [oneTime, setOneTime] = useState<RssPairingResult | null>(null);
    const [generateFailed, setGenerateFailed] = useState(false);
    const generate = useMutation({
        gcTime: 0,
        mutationFn: api.rss.createExtensionKey,
        onSuccess: ({ data }) => {
            void qc.invalidateQueries({ queryKey: keys.extensionKeys });
            // Pairing keys are restricted opaque tokens, never the dashboard's full JWT.
            if (data.token.split(".").length === 3) {
                setGenerateFailed(true);
                return;
            }
            setOneTime(data);
            setLabel("");
        },
        onError: () => setGenerateFailed(true),
        onSettled: (): void => {
            generate.reset();
        },
    });
    const revoke = useMutation({
        mutationFn: api.rss.revokeExtensionKey,
        onSuccess: (_result, id) => {
            if (oneTime?.key.id === id) setOneTime(null);
            void qc.invalidateQueries({ queryKey: keys.extensionKeys });
        },
    });
    return (
        <div className="space-y-4">
            <form
                className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-end"
                onSubmit={(event) => {
                    event.preventDefault();
                    if (label.trim().length > 80) {
                        setGenerateFailed(true);
                        return;
                    }
                    if (label.trim() && !oneTime && !generate.isPending) {
                        setGenerateFailed(false);
                        generate.mutate(label.trim());
                    }
                }}
            >
                <div className="min-w-0 flex-1">
                    <Field
                        label={t("rss.keyLabel")}
                        required
                        maxLength={80}
                        value={label}
                        onChange={(event) => setLabel(event.target.value)}
                    />
                </div>
                <Button
                    type="submit"
                    disabled={!!oneTime}
                    loading={generate.isPending}
                    icon={<KeyRound size={15} />}
                >
                    {t("rss.generateKey")}
                </Button>
            </form>
            {generateFailed && <Failure />}
            {oneTime && (
                <div
                    role="status"
                    className="space-y-3 rounded-xl border border-[var(--color-accent)] bg-[var(--color-accent-dim)] p-4"
                >
                    <p className="text-sm font-semibold">{t("rss.keyOnce")}</p>
                    <label className="block space-y-2">
                        <span className="text-xs">{t("rss.restrictedKey")}</span>
                        <textarea
                            readOnly
                            rows={3}
                            value={oneTime.token}
                            className={`${inputClass} font-mono text-xs`}
                            autoComplete="off"
                        />
                    </label>
                    <p className={hintClass}>{t("rss.keyScope")}</p>
                    <Button type="button" variant="secondary" onClick={() => setOneTime(null)}>
                        {t("rss.keyDismiss")}
                    </Button>
                </div>
            )}
            <ul className="space-y-3">
                {items.map((key) => (
                    <li
                        key={key.id}
                        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--color-border)] p-3"
                    >
                        <div className="min-w-0">
                            <p className="break-words text-sm font-semibold">{key.label}</p>
                            <p className={`${hintClass} mt-1 break-all`}>
                                {key.prefix}… · {t("rss.expiresAt")}: {key.expiresAt}
                            </p>
                            <p className={`${hintClass} mt-1`}>
                                {key.revokedAt ? t("rss.keyRevoked") : t("rss.keyActive")}
                            </p>
                        </div>
                        <Button
                            type="button"
                            variant="secondary"
                            color="rose"
                            disabled={!!key.revokedAt || revoke.isPending}
                            onClick={() => revoke.mutate(key.id)}
                        >
                            {t("rss.revokeKey")}
                        </Button>
                    </li>
                ))}
            </ul>
            {revoke.isError && <Failure />}
        </div>
    );
}

export default function RssPage() {
    const qc = useQueryClient();
    const templates = useQuery({
        queryKey: keys.templates,
        queryFn: async () => (await api.rss.listTemplates()).data,
    });
    const drafts = useQuery({
        queryKey: keys.drafts,
        queryFn: async () => (await api.rss.listDrafts()).data,
    });
    const connection = useQuery({
        queryKey: keys.connection,
        queryFn: async () => (await api.rss.getConnection()).data,
    });
    const extensionKeys = useQuery({
        queryKey: keys.extensionKeys,
        queryFn: async () => (await api.rss.listExtensionKeys()).data,
    });
    const importNas = useMutation({
        mutationFn: api.rss.importNasTemplates,
        onSuccess: () => {
            void qc.invalidateQueries({ queryKey: keys.templates });
        },
    });
    return (
        <div className="min-h-[calc(100svh-var(--app-nav-height))] bg-[var(--color-bg)] text-[var(--color-text)]">
            <div className="mx-auto w-full max-w-6xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
                <header className="space-y-3">
                    <h1 className="flex items-center gap-3 text-2xl font-bold">
                        <Rss size={24} aria-hidden="true" />
                        {t("rss.pageTitle")}
                    </h1>
                    <p className="text-sm text-[var(--color-text-secondary)]">
                        {t("rss.pageHint")}
                    </p>
                    <div className="flex items-start gap-3 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
                        <ShieldCheck
                            size={18}
                            className="mt-0.5 shrink-0 text-[var(--color-accent)]"
                            aria-hidden="true"
                        />
                        <p className="text-sm leading-relaxed">{t("rss.safetyBoundary")}</p>
                    </div>
                    <nav aria-label={t("rss.sections")} className="flex flex-wrap gap-2">
                        {["drafts", "templates", "connection", "manualPause", "extensionKeys"].map(
                            (section) => (
                                <a
                                    key={section}
                                    href={`#rss-${section}`}
                                    className="rounded-lg border border-[var(--color-border)] px-3 py-2.5 text-sm text-[var(--color-text-secondary)] hover:text-[var(--color-accent)] focus-visible:outline-2 focus-visible:outline-[var(--color-accent)]"
                                >
                                    {t(`rss.${section}Title`)}
                                </a>
                            ),
                        )}
                    </nav>
                </header>
                <Section id="rss-drafts" title={t("rss.draftsTitle")} hint={t("rss.draftsHint")}>
                    <DraftForm templates={templates.isError ? [] : (templates.data ?? [])} />
                    <QueryState
                        loading={drafts.isLoading}
                        error={drafts.isError}
                        empty={!drafts.data?.length}
                        onRetry={() => {
                            void drafts.refetch();
                        }}
                    >
                        <div className="space-y-4">
                            {drafts.data?.map((draft) => (
                                <DraftCard
                                    key={draft.id}
                                    draft={draft}
                                    canCreate={
                                        connection.data?.allowCreateDisabled === true &&
                                        connection.data.hasSessionCookie &&
                                        !connection.isError
                                    }
                                />
                            ))}
                        </div>
                    </QueryState>
                </Section>
                <Section
                    id="rss-templates"
                    title={t("rss.templatesTitle")}
                    hint={t("rss.templatesHint")}
                >
                    <Button
                        type="button"
                        variant="secondary"
                        disabled={
                            !connection.data?.origin ||
                            !connection.data.hasReadToken ||
                            connection.isError
                        }
                        loading={importNas.isPending}
                        onClick={() => importNas.mutate()}
                    >
                        {t("rss.importNas")}
                    </Button>
                    <p className={`${hintClass} mb-4 mt-2`}>{t("rss.importNasHint")}</p>
                    {importNas.isError && <Failure />}
                    {importNas.isSuccess && (
                        <p role="status" className={`${hintClass} mb-3`}>
                            {t("rss.importedCount", { count: importNas.data.data.length })}
                        </p>
                    )}
                    <QueryState
                        loading={templates.isLoading}
                        error={templates.isError}
                        empty={!templates.data?.length}
                        onRetry={() => {
                            void templates.refetch();
                        }}
                    >
                        <ul className="space-y-3">
                            {templates.data?.map((template) => (
                                <li
                                    key={template.id}
                                    className="min-w-0 rounded-xl border border-[var(--color-border)] p-4"
                                >
                                    <h3 className="break-words text-sm font-semibold">
                                        {template.name}{" "}
                                        <span className="font-normal text-[var(--color-text-muted)]">
                                            · {template.source} · #{template.id}
                                        </span>
                                    </h3>
                                    <p className={`${hintClass} mt-2 break-words`}>
                                        {t("rss.parserId")}: {template.config.parserId} ·{" "}
                                        {t("rss.filterGroupId")}:{" "}
                                        {template.config.filterGroupId ?? "—"} ·{" "}
                                        {t("rss.downloadSettingId")}:{" "}
                                        {template.config.downloadSettingId ?? "—"}
                                    </p>
                                    <p className={`${hintClass} mt-1`}>
                                        {t("rss.interval")}: {template.config.interval} ·{" "}
                                        {t("rss.proxy")}:{" "}
                                        {template.config.proxy ? t("rss.yes") : t("rss.no")}
                                    </p>
                                    <p className={`${hintClass} mt-1 break-all`}>
                                        {t("rss.savePath")}: {template.config.savePath || "—"}
                                    </p>
                                    <details className="mt-3">
                                        <summary className="cursor-pointer text-xs">
                                            {t("rss.keywordDetails")}
                                        </summary>
                                        <dl className="mt-2 space-y-2 text-xs">
                                            {[
                                                ["fansub", template.config.fansubKeywords],
                                                ["language", template.config.languageKeywords],
                                                ["quality", template.config.qualityKeywords],
                                                [
                                                    "excludeKeywords",
                                                    template.config.excludeKeywords,
                                                ],
                                            ].map(([key, values]) => (
                                                <div key={key as string} className="break-words">
                                                    <dt className="text-[var(--color-text-muted)]">
                                                        {t(`rss.${key}`)}
                                                    </dt>
                                                    <dd>
                                                        {(values as string[]).join(" · ") || "—"}
                                                    </dd>
                                                </div>
                                            ))}
                                            <div>
                                                <dt className="text-[var(--color-text-muted)]">
                                                    {t("rss.excludeBatch")}
                                                </dt>
                                                <dd>
                                                    {template.config.excludeBatch
                                                        ? t("rss.yes")
                                                        : t("rss.no")}
                                                </dd>
                                            </div>
                                        </dl>
                                    </details>
                                </li>
                            ))}
                        </ul>
                    </QueryState>
                    <TemplateForm />
                </Section>
                <Section
                    id="rss-connection"
                    title={t("rss.connectionTitle")}
                    hint={t("rss.connectionHint")}
                >
                    {connection.isLoading && (
                        <p role="status" className={hintClass}>
                            {t("rss.loading")}
                        </p>
                    )}
                    {connection.isError && (
                        <div className="mb-3">
                            <Failure message={t("rss.loadFailed")} />
                            <Button
                                type="button"
                                variant="secondary"
                                onClick={() => {
                                    void connection.refetch();
                                }}
                            >
                                {t("rss.retry")}
                            </Button>
                        </div>
                    )}
                    <ConnectionForm
                        connection={connection.isError ? undefined : connection.data}
                        loading={connection.isLoading}
                    />
                </Section>
                <RssManualPause
                    connection={connection.isError ? undefined : connection.data}
                    connectionRefreshing={connection.isFetching}
                />
                <RssPauseHistory />
                <Section
                    id="rss-extensionKeys"
                    title={t("rss.extensionKeysTitle")}
                    hint={t("rss.extensionKeysHint")}
                >
                    <QueryState
                        loading={extensionKeys.isLoading}
                        error={extensionKeys.isError}
                        empty={false}
                        onRetry={() => {
                            void extensionKeys.refetch();
                        }}
                    >
                        <ExtensionKeys items={extensionKeys.data ?? []} />
                    </QueryState>
                </Section>
            </div>
        </div>
    );
}
