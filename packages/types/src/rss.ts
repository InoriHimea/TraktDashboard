export type RssSource = "mikan" | "kisssub";

export interface RssTemplateConfig {
    parserId: number;
    filterGroupId: number | null;
    downloadSettingId: number | null;
    interval: number;
    proxy: boolean;
    savePath: string;
    fansubKeywords: string[];
    languageKeywords: string[];
    qualityKeywords: string[];
    excludeKeywords: string[];
    excludeBatch: boolean;
}

export interface RssTemplate {
    id: number;
    name: string;
    source: RssSource;
    config: RssTemplateConfig;
    createdAt: string;
}

export interface RssBinding {
    tmdbId: number;
    season: number;
    title: string;
    aliases: string[];
    confirmSingleSeasonFeed: boolean;
    episodeStart?: number;
    episodeEnd?: number;
}

export interface RssPushInput {
    requestId: string;
    feedUrl: string;
    templateId: number;
    binding: RssBinding;
    mode: "draft" | "create-disabled";
}

export interface RssPreviewEntry {
    title: string;
    decision: "allow" | "reject" | "uncertain";
    reason: string;
}

export interface RssPreview {
    entries: RssPreviewEntry[];
    allowed: number;
    rejected: number;
    uncertain: number;
    include: string;
    exclude: string;
}

export interface RssDraft {
    id: number;
    templateId: number;
    source: RssSource;
    feedUrl: string;
    binding: RssBinding;
    status: "draft" | "ready" | "submitting" | "created-disabled" | "uncertain" | "failed";
    preview: RssPreview | null;
    remoteTaskId: number | null;
    error: string | null;
    createdAt: string;
}

export interface RssConnection {
    origin: string | null;
    hasReadToken: boolean;
    hasSessionCookie: boolean;
    allowCreateDisabled: boolean;
    revision: number;
}

export interface RssConnectionInput {
    origin: string;
    readToken?: string | null;
    sessionCookie?: string | null;
    allowCreateDisabled: boolean;
    expectedRevision: number;
}

export interface RssExtensionKey {
    id: number;
    label: string;
    prefix: string;
    expiresAt: string;
    revokedAt: string | null;
}

export interface RssPairingResult {
    token: string;
    key: RssExtensionKey;
}

export interface RssPushResult {
    draftId: number;
    status: RssDraft["status"];
    remoteTaskId: number | null;
    error: string | null;
}

export type RssLifecycleReason =
    | "invalid-binding"
    | "episode-range-unverified"
    | "show-missing"
    | "season-missing"
    | "episode-catalog-incomplete"
    | "air-dates-unknown"
    | "not-fully-aired"
    | "not-fully-watched"
    | "watch-dates-unknown"
    | "buffer-active"
    | "sync-unavailable"
    | "sync-running"
    | "sync-failed"
    | "metadata-unavailable"
    | "delete-queued"
    | "protected"
    | "protection-unknown";

export interface RssLifecyclePreview {
    draftId: number;
    evaluatedAt: string;
    decision: "pause-candidate" | "keep" | "blocked";
    reasons: RssLifecycleReason[];
    readOnly: true;
    executionAllowed: false;
    remoteVerified: false;
    freshness: "unverified";
    evidence: {
        expectedEpisodes: number | null;
        knownEpisodes: number;
        airedEpisodes: number;
        watchedEpisodes: number;
        lastAirDate: string | null;
        bufferUntil: string | null;
        resetAt: string | null;
        syncStatus: string | null;
        lastSyncAt: string | null;
        metadataUpdatedAt: string | null;
    };
}

export interface RssLifecyclePolicyInput {
    enabled: boolean;
    intervalMinutes: number;
    expectedRevision: number;
}

export interface RssLifecyclePolicy {
    draftId: number;
    mode: "dry-run";
    enabled: boolean;
    intervalMinutes: number;
    revision: number;
    workerEnabled: boolean;
    executionAllowed: false;
    nextRunAt: string | null;
    lastCheckedAt: string | null;
    lastOutcome: "recorded" | "unchanged" | "error" | null;
}

export interface RssLifecycleCheck {
    id: number;
    sequence: number;
    policyRevision: number;
    decision: RssLifecyclePreview["decision"] | "error";
    preview: RssLifecyclePreview | null;
    errorCode: "preview-read-failed" | null;
    trigger: "manual" | "scheduled";
    startedAt: string;
    createdAt: string;
}

export interface RssLifecycleManagement {
    policy: RssLifecyclePolicy;
    checks: RssLifecycleCheck[];
}

export interface RssLifecycleCheckResult {
    outcome: "recorded" | "unchanged" | "superseded";
    executionAllowed: false;
}

export type RssPauseActionOutcome =
    | { status: "started" | "disabled_observed_without_post" | "handler_ack_and_disabled_observed" }
    | { status: "not_attempted"; code: string }
    | { status: "uncertain"; phase: "post" | "readback" | "unknown"; code: string };

export interface RssPauseAction {
    id: number;
    remoteTaskId: number;
    outcome: RssPauseActionOutcome;
    createdAt: string;
    finishedAt: string | null;
}

export interface RssPauseActionPage {
    actions: RssPauseAction[];
    nextCursor: number | null;
    historical: true;
    remoteVerified: false;
    executionAllowed: false;
}

export interface RssManualPauseAvailability {
    enabled: boolean;
    scope: "whole-task";
    automatic: false;
}

export interface RssManualPausePreviewInput {
    taskId: number;
    expectedConnectionRevision: number;
}

export interface RssManualPausePreview {
    taskId: number;
    enabled: boolean;
    connectionRevision: number;
    observedAt: string;
    expiresAt: string | null;
    confirmation: string | null;
    scope: "whole-task";
    automatic: false;
}

export interface RssManualPauseConfirmInput {
    confirmation: string;
    confirmWholeTask: true;
    acceptGlobalSchedulerRebuild: true;
}

export type RssManualPauseResult =
    | { status: "not_started"; code: string }
    | { status: "historical_replay"; record: RssPauseActionOutcome }
    | { status: "recorded"; result: RssPauseActionOutcome }
    | { status: "storage_uncertain"; phase: "claim" | "completion" };
