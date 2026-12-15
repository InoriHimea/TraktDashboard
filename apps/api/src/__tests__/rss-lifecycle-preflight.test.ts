import { describe, expect, it, vi } from "vitest";
import { evaluateRssLifecycle } from "../services/rss-lifecycle-rules.js";
import { fingerprintLifecyclePreview } from "../services/rss-lifecycle-planning-rules.js";
import {
    evaluateRssLifecyclePreflight,
    type RssLifecyclePreflightReason,
    type RssLifecyclePreflightResult,
} from "../services/rss-lifecycle-preflight.js";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const clock = new Date("2026-10-19T12:00:00.000Z").getTime();
const at = (offset: number) => new Date(clock + offset);
const iso = (offset: number) => at(offset).toISOString();
const digest = "a".repeat(64);
const otherDigest = "b".repeat(64);
const secret = "SYNTHETIC_ONLY_private-feed_token";
const binding = () => ({
    tmdbId: 42,
    season: 2,
    title: "合成作品",
    aliases: ["合成别名"],
    confirmSingleSeasonFeed: true,
});
const scope = () => ({
    draftId: 12,
    remoteTaskId: 800123,
    binding: binding(),
    feedFingerprint: digest,
});
function facts() {
    return {
        draftId: 12,
        binding: binding(),
        show: { id: 4, tmdbId: 42, lastSyncedAt: at(-90 * minute) as Date | null },
        season: { id: 8, showId: 4, seasonNumber: 2, episodeCount: 2 },
        episodes: [
            {
                id: 10,
                seasonId: 8,
                episodeNumber: 1,
                airDate: at(-30 * day) as Date | string | null,
                watchedAt: at(-3 * day) as Date | null,
                unknownWatchDate: false,
            },
            {
                id: 11,
                seasonId: 8,
                episodeNumber: 2,
                airDate: at(-14 * day) as Date | string | null,
                watchedAt: at(-2 * day) as Date | null,
                unknownWatchDate: false,
            },
        ],
        resetAt: null as Date | null,
        sync: {
            status: "completed",
            lastSyncAt: at(-100 * minute) as Date | null,
            failedShows: [] as number[],
            hasError: false,
        },
        exclusions: [] as Array<{ mode: string; deferUntil: Date | null }>,
        deleteQueued: false,
    };
}
function snapshot(capturedAt: string) {
    return {
        capturedAt,
        policy: {
            draftId: 12,
            mode: "dry-run",
            enabled: true,
            revision: 7,
            executionAllowed: false,
        },
        scope: scope(),
        taskMappings: [
            {
                remoteTaskId: 800123,
                feedFingerprints: [digest],
                targets: [{ draftId: 12, tmdbId: 42, season: 2 }],
            },
        ],
        facts: facts(),
    };
}
function fixture() {
    const before = snapshot(iso(-30 * minute));
    return {
        now: at(0),
        maxLocalAgeMs: 2 * hour,
        recommendation: {
            check: {
                policyRevision: 7,
                decision: "pause-candidate",
                preview: evaluateRssLifecycle(before.facts, at(-50 * minute)),
                errorCode: null as string | null,
                startedAt: iso(-60 * minute),
                createdAt: iso(-40 * minute),
            },
            scopeAtCheck: scope(),
        },
        before,
        after: snapshot(iso(-20 * minute)),
    };
}
type Input = ReturnType<typeof fixture>;
type Change = (input: Input) => void;
// 只供测试构造非法运行时数据，不把 TS 的有效类型冒充入口验证。
function set(input: Input, path: string, value: unknown) {
    const keys = path.split(".");
    let parent = input as unknown as Record<string, unknown>;
    for (const key of keys.slice(0, -1)) parent = parent[key] as Record<string, unknown>;
    parent[keys[keys.length - 1]] = value;
}
function both(input: Input, path: string, value: unknown) {
    set(input, `before.${path}`, value);
    set(input, `after.${path}`, value);
}
function refreshPreview(input: Input) {
    input.recommendation.check.preview = evaluateRssLifecycle(
        input.before.facts,
        new Date(input.recommendation.check.preview.evaluatedAt),
    );
}
const reasonCodes: RssLifecyclePreflightReason[] = [
    "invalid-input",
    "policy-disabled",
    "policy-revision-mismatch",
    "suggestion-unbound",
    "scope-mismatch",
    "facts-scope-mismatch",
    "mapping-ambiguous",
    "candidate-not-pause",
    "candidate-changed",
    "protection-changed",
    "time-invalid",
    "local-window-expired",
];
function fixedResult(result: RssLifecyclePreflightResult) {
    expect(Object.keys(result).sort()).toEqual([
        "executionAllowed",
        "freshness",
        "outcome",
        "readOnly",
        "reasons",
        "remoteVerified",
    ]);
    expect(result).toMatchObject({
        readOnly: true,
        executionAllowed: false,
        remoteVerified: false,
        freshness: "unverified",
    });
    expect(new Set(result.reasons).size).toBe(result.reasons.length);
    for (const reason of result.reasons) expect(reasonCodes).toContain(reason);
    const output = JSON.stringify(result);
    for (const sensitive of [
        secret,
        digest,
        otherDigest,
        "800123",
        "https://",
        "remoteTaskId",
        "actions",
    ])
        expect(output).not.toContain(sensitive);
}
function blocked(input: unknown, reason: RssLifecyclePreflightReason) {
    const result = evaluateRssLifecyclePreflight(input);
    fixedResult(result);
    expect(result.outcome).toBe("blocked");
    if (reason === "invalid-input") expect(result.reasons).toEqual([reason]);
    else expect(result.reasons).toContain(reason);
    return result;
}
function consistent(input: unknown) {
    const result = evaluateRssLifecyclePreflight(input);
    fixedResult(result);
    expect(result).toEqual({
        outcome: "offline-consistent-only",
        reasons: [],
        readOnly: true,
        executionAllowed: false,
        remoteVerified: false,
        freshness: "unverified",
    });
}
function currentCandidatesUnchanged(input: Input) {
    for (const snapshot of [input.before, input.after]) {
        const current = evaluateRssLifecycle(snapshot.facts, new Date(snapshot.capturedAt));
        expect(current).toMatchObject({ decision: "pause-candidate", reasons: [] });
        expect(fingerprintLifecyclePreview(current)).toBe(
            fingerprintLifecyclePreview(input.recommendation.check.preview),
        );
    }
}

describe("RSS 最小离线一致性门禁，不提供执行凭证", () => {
    it("完整 synthetic fixture 只返回固定只读结论，不要求 check 的 id/sequence/trigger", () => {
        const input = fixture();
        expect(input.recommendation.check.preview.evidence).toMatchObject({
            expectedEpisodes: 2,
            knownEpisodes: 2,
            airedEpisodes: 2,
            watchedEpisodes: 2,
        });
        consistent(input);
    });
    it("比较完整规范化 binding，接受原 schema 的 trim/default 而不是对象键顺序", () => {
        const input = fixture();
        input.recommendation.scopeAtCheck.binding.title = "  合成作品  ";
        input.before.scope.binding.aliases = [" 合成别名 "];
        const b = input.after.facts.binding;
        set(input, "after.facts.binding", {
            confirmSingleSeasonFeed: b.confirmSingleSeasonFeed,
            aliases: b.aliases,
            title: b.title,
            season: b.season,
            tmdbId: b.tmdbId,
        });
        consistent(input);
        for (const path of [
            "recommendation.scopeAtCheck.binding",
            "before.scope.binding",
            "after.scope.binding",
            "before.facts.binding",
            "after.facts.binding",
        ])
            set(input, `${path}.aliases`, []);
        const historical = input.recommendation.scopeAtCheck.binding as Partial<
            ReturnType<typeof binding>
        >;
        delete historical.aliases;
        consistent(input);
    });
    it.each(["1999-12-01", "1999-12-01T00:00:00Z", "1999-12-01T00:00:00+08:00", at(-500 * day)])(
        "合法历史播出 %s、观看和 reset 不套采集 TTL",
        (airDate) => {
            const input = fixture();
            for (const snapshot of [input.before, input.after]) {
                snapshot.facts.episodes[0].airDate = airDate;
                snapshot.facts.episodes[0].watchedAt = at(-200 * day);
                snapshot.facts.resetAt = at(-300 * day);
            }
            refreshPreview(input);
            consistent(input);
        },
    );
    it("采集 age == budget 可以通过", () => {
        const input = fixture();
        both(input, "facts.show.lastSyncedAt", at(-input.maxLocalAgeMs));
        both(input, "facts.sync.lastSyncAt", at(-input.maxLocalAgeMs));
        refreshPreview(input);
        consistent(input);
    });
    it.each([0, -2 * hour])("建议/采集/证据可在同一合法边界时刻 %s，顺序允许等号", (offset) => {
        const input = fixture();
        const timestamp = iso(offset);
        input.recommendation.check.startedAt = timestamp;
        input.recommendation.check.preview.evaluatedAt = timestamp;
        input.recommendation.check.createdAt = timestamp;
        input.before.capturedAt = timestamp;
        input.after.capturedAt = timestamp;
        both(input, "facts.show.lastSyncedAt", at(offset));
        both(input, "facts.sync.lastSyncAt", at(offset));
        refreshPreview(input);
        consistent(input);
    });
    it("接受恰好 1000 集以及正安全整数 ID/revision 上界", () => {
        const input = fixture();
        for (const snapshot of [input.before, input.after]) {
            snapshot.facts.season.episodeCount = 1000;
            snapshot.facts.episodes = Array.from({ length: 1000 }, (_, index) => ({
                id: 1000 + index,
                seasonId: 8,
                episodeNumber: index + 1,
                airDate: at(-14 * day),
                watchedAt: at(-2 * day),
                unknownWatchDate: false,
            }));
            snapshot.scope.remoteTaskId = Number.MAX_SAFE_INTEGER;
            snapshot.taskMappings[0].remoteTaskId = Number.MAX_SAFE_INTEGER;
            snapshot.policy.revision = Number.MAX_SAFE_INTEGER;
        }
        input.recommendation.scopeAtCheck.remoteTaskId = Number.MAX_SAFE_INTEGER;
        input.recommendation.check.policyRevision = Number.MAX_SAFE_INTEGER;
        refreshPreview(input);
        consistent(input);
    });
    it("保护列表仅重排不阻断，重复及过期记录仍原样保留", () => {
        const input = fixture();
        const a = { mode: "defer", deferUntil: at(-2 * day) };
        const b = { mode: "defer", deferUntil: at(-3 * day) };
        input.before.facts.exclusions = [a, b, a];
        input.after.facts.exclusions = [b, a, a];
        currentCandidatesUnchanged(input);
        consistent(input);
    });
    it.each(["过期内容", "重复数"])("候选指纹相同仍阻断保护%s变化", (kind) => {
        const input = fixture();
        input.before.facts.exclusions = [{ mode: "defer", deferUntil: at(-3 * day) }];
        input.after.facts.exclusions =
            kind === "过期内容"
                ? [{ mode: "defer", deferUntil: at(-2 * day) }]
                : [
                      { mode: "defer", deferUntil: at(-3 * day) },
                      { mode: "defer", deferUntil: at(-3 * day) },
                  ];
        currentCandidatesUnchanged(input);
        expect(blocked(input, "protection-changed").reasons).toEqual(["protection-changed"]);
    });

    const scopeChanges: Array<[string, Change, RssLifecyclePreflightReason]> = [
        [
            "缺历史 scope 不得倒填",
            (v) => set(v, "recommendation.scopeAtCheck", null),
            "suggestion-unbound",
        ],
        ["缺 before scope", (v) => set(v, "before.scope", null), "scope-mismatch"],
        ["缺 after scope", (v) => set(v, "after.scope", null), "scope-mismatch"],
        [
            "旧建议 draft",
            (v) => {
                v.recommendation.check.preview.draftId++;
            },
            "scope-mismatch",
        ],
        [
            "策略 draft",
            (v) => {
                v.before.policy.draftId++;
            },
            "scope-mismatch",
        ],
        [
            "历史 draft",
            (v) => {
                v.recommendation.scopeAtCheck.draftId++;
            },
            "scope-mismatch",
        ],
        [
            "当前 draft",
            (v) => {
                v.before.scope.draftId++;
            },
            "scope-mismatch",
        ],
        [
            "任务 ID",
            (v) => {
                v.before.scope.remoteTaskId++;
            },
            "scope-mismatch",
        ],
        [
            "feed 摘要",
            (v) => {
                v.after.scope.feedFingerprint = otherDigest;
            },
            "scope-mismatch",
        ],
        [
            "完整标题",
            (v) => {
                v.before.scope.binding.title = "另一标题";
            },
            "scope-mismatch",
        ],
        [
            "完整别名",
            (v) => {
                v.recommendation.scopeAtCheck.binding.aliases.push("另一个别名");
            },
            "scope-mismatch",
        ],
        [
            "scope TMDB",
            (v) => {
                v.before.scope.binding.tmdbId++;
            },
            "scope-mismatch",
        ],
        [
            "scope 季",
            (v) => {
                v.before.scope.binding.season++;
            },
            "scope-mismatch",
        ],
        [
            "全部都未确认单季",
            (v) => {
                for (const path of [
                    "recommendation.scopeAtCheck.binding",
                    "before.scope.binding",
                    "after.scope.binding",
                    "before.facts.binding",
                    "after.facts.binding",
                ])
                    set(v, `${path}.confirmSingleSeasonFeed`, false);
            },
            "scope-mismatch",
        ],
        [
            "全部绑定都有集数范围",
            (v) => {
                for (const path of [
                    "recommendation.scopeAtCheck.binding",
                    "before.scope.binding",
                    "after.scope.binding",
                    "before.facts.binding",
                    "after.facts.binding",
                ]) {
                    set(v, `${path}.episodeStart`, 1);
                    set(v, `${path}.episodeEnd`, 2);
                }
            },
            "scope-mismatch",
        ],
        [
            "事实 draft",
            (v) => {
                v.before.facts.draftId++;
            },
            "facts-scope-mismatch",
        ],
        [
            "事实完整 binding",
            (v) => {
                v.before.facts.binding.aliases.push("其它");
            },
            "facts-scope-mismatch",
        ],
        [
            "同计数但其它作品",
            (v) => {
                v.before.facts.show.tmdbId++;
            },
            "facts-scope-mismatch",
        ],
        [
            "季归属作品外键",
            (v) => {
                v.before.facts.season.showId++;
            },
            "facts-scope-mismatch",
        ],
        [
            "事实季号",
            (v) => {
                v.before.facts.season.seasonNumber++;
            },
            "facts-scope-mismatch",
        ],
        [
            "集归属季外键",
            (v) => {
                v.before.facts.episodes[0].seasonId++;
            },
            "facts-scope-mismatch",
        ],
        [
            "窗口内本地 show ID 变化",
            (v) => {
                v.after.facts.show.id++;
                v.after.facts.season.showId++;
            },
            "facts-scope-mismatch",
        ],
        [
            "窗口内本地 season ID 变化",
            (v) => {
                v.after.facts.season.id++;
                v.after.facts.episodes.forEach((episode) => {
                    episode.seasonId++;
                });
            },
            "facts-scope-mismatch",
        ],
    ];
    it.each(scopeChanges)("范围/事实错绑：%s", (_name, change, reason) => {
        const input = fixture();
        change(input);
        blocked(input, reason);
    });
    it("作品/季身份投影不改变计数或旧指纹，也必须另行阻断", () => {
        const input = fixture();
        input.before.facts.show.tmdbId = 999;
        input.after.facts.season.showId = 999;
        currentCandidatesUnchanged(input);
        blocked(input, "facts-scope-mismatch");
    });
    it("仅本入口拒绝 null 集外键，原纯规则的 null 外键能力不变", () => {
        const input = fixture();
        const original = {
            ...input.before.facts,
            episodes: input.before.facts.episodes.map((episode) => ({
                ...episode,
                seasonId: null,
            })),
        };
        expect(evaluateRssLifecycle(original, at(-50 * minute)).decision).toBe("pause-candidate");
        set(input, "before.facts.episodes.0.seasonId", null);
        blocked(input, "invalid-input");
    });

    const mappingChanges: Array<[string, Change]> = [
        ["未知集合", (v) => set(v, "before.taskMappings", null)],
        [
            "空集合",
            (v) => {
                v.before.taskMappings = [];
            },
        ],
        [
            "重复映射行不去重",
            (v) => {
                v.before.taskMappings.push(v.before.taskMappings[0]);
            },
        ],
        [
            "其它任务行不先过滤",
            (v) => {
                v.before.taskMappings.push({ ...v.before.taskMappings[0], remoteTaskId: 999 });
            },
        ],
        [
            "错误任务 ID",
            (v) => {
                v.after.taskMappings[0].remoteTaskId++;
            },
        ],
        [
            "零 feed",
            (v) => {
                v.before.taskMappings[0].feedFingerprints = [];
            },
        ],
        [
            "多 feed",
            (v) => {
                v.before.taskMappings[0].feedFingerprints.push(otherDigest);
            },
        ],
        [
            "重复 feed 不去重",
            (v) => {
                v.before.taskMappings[0].feedFingerprints.push(digest);
            },
        ],
        [
            "错误 feed",
            (v) => {
                v.after.taskMappings[0].feedFingerprints = [otherDigest];
            },
        ],
        [
            "零 target",
            (v) => {
                v.before.taskMappings[0].targets = [];
            },
        ],
        [
            "重复 target",
            (v) => {
                v.before.taskMappings[0].targets.push(v.before.taskMappings[0].targets[0]);
            },
        ],
        [
            "共享草稿",
            (v) => {
                v.before.taskMappings[0].targets.push({ draftId: 13, tmdbId: 42, season: 2 });
            },
        ],
        [
            "多季",
            (v) => {
                v.after.taskMappings[0].targets.push({ draftId: 12, tmdbId: 42, season: 3 });
            },
        ],
        [
            "错误 target draft",
            (v) => {
                v.before.taskMappings[0].targets[0].draftId++;
            },
        ],
        [
            "错误 target TMDB",
            (v) => {
                v.before.taskMappings[0].targets[0].tmdbId++;
            },
        ],
        [
            "错误 target 季",
            (v) => {
                v.before.taskMappings[0].targets[0].season++;
            },
        ],
    ];
    it.each(mappingChanges)("相关映射必须原样唯一：%s", (_name, change) => {
        const input = fixture();
        change(input);
        blocked(input, "mapping-ambiguous");
    });

    const policyChanges: Array<[string, Change, RssLifecyclePreflightReason]> = [
        [
            "before 关闭",
            (v) => {
                v.before.policy.enabled = false;
            },
            "policy-disabled",
        ],
        [
            "after 关闭",
            (v) => {
                v.after.policy.enabled = false;
            },
            "policy-disabled",
        ],
        [
            "旧建议 revision",
            (v) => {
                v.recommendation.check.policyRevision--;
            },
            "policy-revision-mismatch",
        ],
        [
            "窗口 revision",
            (v) => {
                v.after.policy.revision++;
            },
            "policy-revision-mismatch",
        ],
        [
            "建议 keep",
            (v) => {
                v.recommendation.check.decision = "keep";
            },
            "candidate-not-pause",
        ],
        [
            "建议 blocked",
            (v) => {
                v.recommendation.check.decision = "blocked";
            },
            "candidate-not-pause",
        ],
        [
            "建议 error",
            (v) => {
                v.recommendation.check.decision = "error";
            },
            "candidate-not-pause",
        ],
        [
            "errorCode 不为空",
            (v) => {
                v.recommendation.check.errorCode = secret;
            },
            "candidate-not-pause",
        ],
        [
            "preview decision",
            (v) => {
                v.recommendation.check.preview.decision = "keep";
            },
            "candidate-not-pause",
        ],
        [
            "preview reasons",
            (v) => {
                v.recommendation.check.preview.reasons = ["protected"];
            },
            "candidate-not-pause",
        ],
        ["空 preview", (v) => set(v, "recommendation.check.preview", null), "candidate-not-pause"],
    ];
    it.each(policyChanges)("策略/建议语义阻断：%s", (_name, change, reason) => {
        const input = fixture();
        change(input);
        blocked(input, reason);
    });
    it.each([
        ["expectedEpisodes", 3],
        ["knownEpisodes", 1],
        ["airedEpisodes", 1],
        ["watchedEpisodes", 1],
        ["lastAirDate", iso(-13 * day)],
        ["bufferUntil", iso(-6 * day)],
        ["resetAt", iso(-10 * day)],
        ["syncStatus", "fabricated-completed"],
    ] as const)("伪 preview evidence.%s 不能靠候选标签通过", (field, value) => {
        const input = fixture();
        set(input, `recommendation.check.preview.evidence.${field}`, value);
        blocked(input, "candidate-changed");
    });

    const currentChanges: Array<[string, Change]> = [
        [
            "before 未看",
            (v) => {
                v.before.facts.episodes[0].watchedAt = null;
            },
        ],
        [
            "after 未看",
            (v) => {
                v.after.facts.episodes[0].watchedAt = null;
            },
        ],
        [
            "缺集",
            (v) => {
                v.before.facts.episodes.pop();
            },
        ],
        [
            "重复集 ID",
            (v) => {
                v.before.facts.episodes[1].id = v.before.facts.episodes[0].id;
            },
        ],
        [
            "重复集号",
            (v) => {
                v.before.facts.episodes[1].episodeNumber = 1;
            },
        ],
        [
            "缓冲未过",
            (v) => {
                v.after.facts.episodes[1].airDate = at(-day);
            },
        ],
        [
            "尚未播出",
            (v) => {
                v.before.facts.episodes[1].airDate = at(day);
            },
        ],
        [
            "观看重置",
            (v) => {
                v.after.facts.resetAt = at(-day);
            },
        ],
        [
            "未知观看日期",
            (v) => {
                v.before.facts.episodes[0].unknownWatchDate = true;
                v.before.facts.episodes[0].watchedAt = null;
            },
        ],
        [
            "永久保护",
            (v) => {
                v.before.facts.exclusions = [{ mode: "never", deferUntil: null }];
            },
        ],
        [
            "延期未知",
            (v) => {
                v.after.facts.exclusions = [{ mode: "defer", deferUntil: null }];
            },
        ],
        [
            "未知保护",
            (v) => {
                v.before.facts.exclusions = [{ mode: "new-unknown-mode", deferUntil: null }];
            },
        ],
        [
            "删除队列",
            (v) => {
                v.after.facts.deleteQueued = true;
            },
        ],
        [
            "同步运行",
            (v) => {
                v.before.facts.sync.status = "running";
            },
        ],
        [
            "失败作品",
            (v) => {
                v.before.facts.sync.failedShows = [42];
            },
        ],
        [
            "同步错误",
            (v) => {
                v.after.facts.sync.hasError = true;
            },
        ],
        ["缺作品", (v) => set(v, "before.facts.show", null)],
        ["缺季", (v) => set(v, "before.facts.season", null)],
        ["缺同步", (v) => set(v, "after.facts.sync", null)],
    ];
    it.each(currentChanges)("当前候选仍受既有纯规则约束：%s", (_name, change) => {
        const input = fixture();
        change(input);
        blocked(input, "candidate-not-pause");
    });
    it.each(["bufferUntil 边界", "旧时刻延期尚有效", "观看发生在旧评估后"])(
        "两个当前快照全候选，仍拒绝伪历史候选：%s",
        (kind) => {
            const input = fixture();
            const oldIso = input.recommendation.check.preview.evaluatedAt;
            const old = new Date(oldIso).getTime();
            for (const snapshot of [input.before, input.after]) {
                if (kind === "bufferUntil 边界")
                    snapshot.facts.episodes[1].airDate = new Date(old - 7 * day);
                else if (kind === "旧时刻延期尚有效")
                    snapshot.facts.exclusions = [
                        { mode: "defer", deferUntil: new Date(old + 5 * minute) },
                    ];
                else snapshot.facts.episodes[1].watchedAt = new Date(old + 5 * minute);
            }
            input.recommendation.check.preview = evaluateRssLifecycle(
                input.before.facts,
                new Date(input.before.capturedAt),
            );
            input.recommendation.check.preview.evaluatedAt = oldIso;
            currentCandidatesUnchanged(input);
            expect(evaluateRssLifecycle(input.before.facts, new Date(old)).decision).not.toBe(
                "pause-candidate",
            );
            blocked(input, "candidate-not-pause");
        },
    );

    it.each(
        ["before", "after"].flatMap((side) =>
            ["延期", "观看"].map((kind) => [side, kind] as const),
        ),
    )("历史时刻必须同时覆盖两个快照，而非只重算其中一个：%s %s", (side, kind) => {
        const input = fixture();
        const old = new Date(input.recommendation.check.preview.evaluatedAt);
        if (kind === "延期")
            set(input, `${side}.facts.exclusions`, [
                { mode: "defer", deferUntil: new Date(old.getTime() + 5 * minute) },
            ]);
        else set(input, `${side}.facts.episodes.1.watchedAt`, new Date(old.getTime() + 5 * minute));
        currentCandidatesUnchanged(input);
        expect(
            evaluateRssLifecycle(side === "before" ? input.before.facts : input.after.facts, old)
                .decision,
        ).not.toBe("pause-candidate");
        expect(
            evaluateRssLifecycle(side === "before" ? input.after.facts : input.before.facts, old)
                .decision,
        ).toBe("pause-candidate");
        blocked(input, "candidate-not-pause");
    });

    // 字段类型、范围、未知字段属于 invalid-input；解析后策略/关系/时间违例使用业务码。
    const idPaths = [
        "recommendation.check.policyRevision",
        "recommendation.check.preview.draftId",
        "recommendation.scopeAtCheck.draftId",
        "recommendation.scopeAtCheck.remoteTaskId",
        "recommendation.scopeAtCheck.binding.tmdbId",
        "before.policy.draftId",
        "after.policy.revision",
        "before.scope.draftId",
        "after.scope.remoteTaskId",
        "before.facts.draftId",
        "before.facts.binding.tmdbId",
        "before.facts.show.id",
        "after.facts.show.tmdbId",
        "before.facts.season.id",
        "before.facts.season.showId",
        "before.facts.episodes.0.id",
        "after.facts.episodes.0.seasonId",
        "before.taskMappings.0.remoteTaskId",
        "before.taskMappings.0.targets.0.draftId",
        "after.taskMappings.0.targets.0.tmdbId",
    ];
    const invalidIds = [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "12"];
    it.each(idPaths.flatMap((path) => invalidIds.map((value) => [path, value] as const)))(
        "ID/revision 不 coerce 且必须正安全整数：%s = %s",
        (path, value) => {
            const input = fixture();
            set(input, path, value);
            blocked(input, "invalid-input");
        },
    );
    it.each([0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "7200000", undefined])(
        "必须显式给出正安全整数预算：%s",
        (budget) => {
            const input = fixture();
            set(input, "maxLocalAgeMs", budget);
            blocked(input, "invalid-input");
        },
    );
    it("预算缺失不使用默认 TTL", () => {
        const input = fixture() as Partial<Input>;
        delete input.maxLocalAgeMs;
        blocked(input, "invalid-input");
    });
    it.each([
        ["before.scope.binding.season", 0],
        ["before.scope.binding.season", 100],
        ["before.facts.season.seasonNumber", 0],
        ["before.taskMappings.0.targets.0.season", 100],
        ["before.facts.season.episodeCount", 1001],
        ["before.facts.season.episodeCount", 0],
        ["before.facts.episodes.0.episodeNumber", 1001],
        ["before.facts.episodes.0.episodeNumber", 0],
        ["before.scope.feedFingerprint", "A".repeat(64)],
        ["before.scope.feedFingerprint", "a".repeat(63)],
        ["before.taskMappings.0.feedFingerprints.0", `https://fixture.invalid/${secret}`],
        ["before.scope.binding.title", "x".repeat(121)],
        ["before.scope.binding.aliases", Array(13).fill("a")],
        ["before.scope.binding.episodeStart", 1],
        ["before.scope.binding.episodeEnd", 1],
        ["before.facts.show.lastSyncedAt", iso(-90 * minute)],
        ["before.facts.episodes.0.watchedAt", iso(-2 * day)],
        ["before.facts.resetAt", iso(-3 * day)],
        ["before.facts.sync.failedShows", {}],
        ["before.policy.enabled", "true"],
        ["before.facts.deleteQueued", "false"],
        ["now", iso(0)],
        ["before.facts.exclusions", undefined],
    ] as const)("结构/范围非法：%s", (path, value) => {
        const input = fixture();
        set(input, path, value);
        blocked(input, "invalid-input");
    });
    it.each([
        ["before.policy.mode", "execute"],
        ["after.policy.executionAllowed", true],
        ["recommendation.check.preview.readOnly", false],
        ["recommendation.check.preview.executionAllowed", true],
        ["recommendation.check.preview.remoteVerified", true],
        ["recommendation.check.preview.freshness", "verified"],
    ] as const)("不能伪造模式/固定标记：%s", (path, value) => {
        const input = fixture();
        set(input, path, value);
        blocked(input, "invalid-input");
    });
    const extraPaths = [
        "",
        "recommendation",
        "recommendation.check",
        "recommendation.scopeAtCheck",
        "recommendation.scopeAtCheck.binding",
        "recommendation.check.preview",
        "recommendation.check.preview.evidence",
        ...["before", "after"].flatMap((prefix) =>
            [
                "",
                "policy",
                "scope",
                "scope.binding",
                "taskMappings.0",
                "taskMappings.0.targets.0",
                "facts",
                "facts.binding",
                "facts.show",
                "facts.season",
                "facts.episodes.0",
                "facts.sync",
                "facts.exclusions.0",
            ].map((suffix) => (suffix ? `${prefix}.${suffix}` : prefix)),
        ),
    ];
    it.each(extraPaths)("每层严格拒绝额外字段：%s", (path) => {
        const input = fixture();
        both(input, "facts.exclusions", [{ mode: "defer", deferUntil: at(-2 * day) }]);
        set(
            input,
            path ? `${path}.privateFeedUrl` : "privateFeedUrl",
            `https://fixture.invalid/${secret}`,
        );
        blocked(input, "invalid-input");
    });
    it.each([
        ["before.facts.episodes", 1001],
        ["before.facts.exclusions", 257],
        ["before.taskMappings", 65],
        ["before.taskMappings.0.feedFingerprints", 17],
        ["before.taskMappings.0.targets", 17],
        ["before.facts.sync.failedShows", 1001],
    ] as const)("每个集合有显式上界：%s", (path, count) => {
        const input = fixture();
        const sample = path.endsWith("episodes")
            ? input.before.facts.episodes[0]
            : path.endsWith("exclusions")
              ? { mode: "defer", deferUntil: at(-2 * day) }
              : path.endsWith("taskMappings")
                ? input.before.taskMappings[0]
                : path.endsWith("feedFingerprints")
                  ? digest
                  : path.endsWith("targets")
                    ? input.before.taskMappings[0].targets[0]
                    : 42;
        set(input, path, Array(count).fill(sample));
        blocked(input, "invalid-input");
    });

    it.each([
        "2026-02-30T12:00:00Z",
        "2025-02-29T12:00:00Z",
        "2026-04-31T12:00:00Z",
        "2026-13-01T12:00:00Z",
        "2026-10-00T12:00:00Z",
        "2026-10-19T24:00:00Z",
        "2026-10-19T12:60:00Z",
        "2026-10-19T12:00:60Z",
        "2026-10-19T12:00:00",
        "2026-10-19T12:00:00+00:00",
        "2026-10-19T12:00:00.0001Z",
        "not-a-date",
    ])("新采集时间严格 UTC、拒绝滚动日期：%s", (value) => {
        const input = fixture();
        input.before.capturedAt = value;
        blocked(input, "invalid-input");
    });
    it.each([
        "recommendation.check.startedAt",
        "recommendation.check.createdAt",
        "recommendation.check.preview.evaluatedAt",
        "after.capturedAt",
        ...["lastAirDate", "bufferUntil", "resetAt", "lastSyncAt", "metadataUpdatedAt"].map(
            (field) => `recommendation.check.preview.evidence.${field}`,
        ),
    ])("所有建议/preview 日期也拒绝溢出：%s", (path) => {
        const input = fixture();
        set(input, path, "2026-02-30T12:00:00.000Z");
        blocked(input, "invalid-input");
    });
    it.each([
        "2026-02-30",
        "2025-02-29T00:00:00Z",
        "2026-09-01T00:00:00",
        "2026-09-01T00:00:00+14:30",
        "2026-09-01T24:00:00Z",
        "garbage",
    ])("播出字符串也严格验证日历和时区：%s", (airDate) => {
        const input = fixture();
        input.before.facts.episodes[0].airDate = airDate;
        blocked(input, "invalid-input");
    });
    it.each([
        "now",
        "before.facts.show.lastSyncedAt",
        "after.facts.sync.lastSyncAt",
        "before.facts.resetAt",
        "before.facts.episodes.0.airDate",
        "after.facts.episodes.0.watchedAt",
        "before.facts.exclusions.0.deferUntil",
    ])("非法 Date 不可通过：%s", (path) => {
        const input = fixture();
        input.before.facts.exclusions = [{ mode: "defer", deferUntil: at(-2 * day) }];
        set(input, path, new Date(NaN));
        blocked(input, "invalid-input");
    });
    it.each([
        "2026-10-19T11:00:00Z",
        "2026-10-19T11:00:00.0Z",
        "2026-10-19T11:00:00.00Z",
        "2026-10-19T11:00:00.000Z",
    ])("新时间允许无毫秒和 DTO 的 1..3 位毫秒：%s", (startedAt) => {
        const input = fixture();
        input.recommendation.check.startedAt = startedAt;
        consistent(input);
    });
    it.each([
        ["recommendation.check.startedAt", iso(-49 * minute)],
        ["recommendation.check.preview.evaluatedAt", iso(-39 * minute)],
        ["recommendation.check.createdAt", iso(-29 * minute)],
        ["before.capturedAt", iso(-19 * minute)],
        ["after.capturedAt", iso(1)],
        ["recommendation.check.preview.evidence.lastSyncAt", iso(-45 * minute)],
        ["recommendation.check.preview.evidence.metadataUpdatedAt", iso(-45 * minute)],
        ["before.facts.sync.lastSyncAt", at(-45 * minute)],
        ["after.facts.show.lastSyncedAt", at(1)],
        ["before.facts.sync.lastSyncAt", null],
        ["after.facts.show.lastSyncedAt", null],
        ["recommendation.check.preview.evidence.lastSyncAt", null],
        ["recommendation.check.preview.evidence.metadataUpdatedAt", null],
    ] as const)("可解析但未来、逆序或缺采集时间：%s", (path, value) => {
        const input = fixture();
        set(input, path, value);
        blocked(input, "time-invalid");
    });
    const agePaths = [
        "recommendation.check.startedAt",
        "recommendation.check.preview.evaluatedAt",
        "recommendation.check.createdAt",
        "before.capturedAt",
        "after.capturedAt",
        "recommendation.check.preview.evidence.lastSyncAt",
        "recommendation.check.preview.evidence.metadataUpdatedAt",
        "before.facts.sync.lastSyncAt",
        "after.facts.sync.lastSyncAt",
        "before.facts.show.lastSyncedAt",
        "after.facts.show.lastSyncedAt",
    ];
    it.each(agePaths)("每个采集/建议时间相对同一 now，age = budget+1ms 阻断：%s", (path) => {
        const input = fixture();
        const value = at(-input.maxLocalAgeMs - 1);
        set(input, path, path.includes(".facts.") ? value : value.toISOString());
        blocked(input, "local-window-expired");
    });
    it("局部年龄均未超期也不能叠加预算，事实和所有 preview 统一相对 now", () => {
        const input = fixture();
        input.recommendation.check.startedAt = iso(-110 * minute);
        input.recommendation.check.preview.evaluatedAt = iso(-100 * minute);
        input.recommendation.check.createdAt = iso(-90 * minute);
        input.before.capturedAt = iso(-70 * minute);
        input.after.capturedAt = iso(-60 * minute);
        both(input, "facts.show.lastSyncedAt", at(-3 * hour));
        both(input, "facts.sync.lastSyncAt", at(-3 * hour));
        refreshPreview(input);
        for (const localTime of [
            input.before.capturedAt,
            input.after.capturedAt,
            input.recommendation.check.preview.evaluatedAt,
        ])
            expect(new Date(localTime).getTime() - at(-3 * hour).getTime()).toBeLessThanOrEqual(
                input.maxLocalAgeMs,
            );
        currentCandidatesUnchanged(input);
        expect(blocked(input, "local-window-expired").reasons).toEqual(["local-window-expired"]);
    });
    it.each(["旧 check", "旧同步/元数据"])("只刷 evaluatedAt/capturedAt 不能复活%s", (kind) => {
        const input = fixture();
        if (kind === "旧 check") {
            input.recommendation.check.startedAt = iso(-4 * hour);
            input.recommendation.check.createdAt = iso(-3 * hour);
        } else {
            both(input, "facts.show.lastSyncedAt", at(-3 * hour));
            both(input, "facts.sync.lastSyncAt", at(-3 * hour));
            refreshPreview(input);
        }
        input.recommendation.check.preview.evaluatedAt = iso(-45 * minute);
        input.before.capturedAt = iso(-10 * minute);
        input.after.capturedAt = iso(-5 * minute);
        currentCandidatesUnchanged(input);
        blocked(input, "local-window-expired");
    });

    it("深冻结 Date/数组/对象后重复求值确定且无任何输入变异，不读取系统时钟", () => {
        const input = fixture();
        function freeze(value: unknown) {
            if (value && typeof value === "object") {
                Object.values(value).forEach(freeze);
                Object.freeze(value);
            }
        }
        const original = JSON.stringify(input);
        freeze(input);
        const systemClock = vi.spyOn(Date, "now").mockImplementation(() => {
            throw new Error("禁止系统时间");
        });
        let first: RssLifecyclePreflightResult | undefined;
        let second: RssLifecyclePreflightResult | undefined;
        let calls = -1;
        try {
            first = evaluateRssLifecyclePreflight(input);
            second = evaluateRssLifecyclePreflight(input);
            calls = systemClock.mock.calls.length;
        } finally {
            systemClock.mockRestore();
        }
        expect(calls).toBe(0);
        consistent(input);
        expect(first).toEqual(second);
        expect(JSON.stringify(input)).toBe(original);
        expect(input.now.getTime()).toBe(clock);
    });
    it.each(["", "before", "before.facts", "before.facts.episodes.0", "before.scope.binding"])(
        "拒绝 getter 且绝不调用：%s",
        (path) => {
            const input = fixture();
            let target = input as unknown as Record<string, unknown>;
            if (path)
                for (const key of path.split(".")) target = target[key] as Record<string, unknown>;
            const getter = vi.fn(() => {
                throw new Error(secret);
            });
            Object.defineProperty(target, "privateValue", { enumerable: true, get: getter });
            blocked(input, "invalid-input");
            expect(getter).not.toHaveBeenCalled();
        },
    );
    it("拒绝 Proxy 且不触发 get/ownKeys/getPrototypeOf 回调", () => {
        const trap = vi.fn((): never => {
            throw new Error(secret);
        });
        const proxy = new Proxy(fixture(), { get: trap, ownKeys: trap, getPrototypeOf: trap });
        blocked(proxy, "invalid-input");
        const input = fixture();
        set(
            input,
            "before.scope",
            new Proxy(input.before.scope, { get: trap, ownKeys: trap, getPrototypeOf: trap }),
        );
        blocked(input, "invalid-input");
        expect(trap).not.toHaveBeenCalled();
    });
    it("拒绝输入回调、Date 方法覆写，不调用 toJSON/getTime", () => {
        const callback = vi.fn(() => {
            throw new Error(secret);
        });
        const input = fixture();
        set(input, "toJSON", callback);
        blocked(input, "invalid-input");
        const another = fixture();
        Object.defineProperty(another.now, "getTime", { value: callback });
        blocked(another, "invalid-input");
        expect(callback).not.toHaveBeenCalled();
    });
    it.each([
        null,
        undefined,
        true,
        7,
        "input",
        [],
        new Map(),
        new Set(),
        /rss/,
        Object.create(null),
        Object.create({ custom: true }),
        Object.create(Date.prototype),
        new (class CustomDate extends Date {})(clock),
    ])("拒绝非数据入口/自定义原型 %#", (input) => {
        blocked(input, "invalid-input");
    });
    it.each([
        "根循环",
        "嵌套循环",
        "过深",
        "稀疏超大数组",
        "组合过大",
        "超长字符串",
        "symbol",
        "隐藏字段",
        "数组额外字段",
    ])("复制限额与数据形态防护：%s", (kind) => {
        const input = fixture();
        if (kind === "根循环") set(input, "self", input);
        else if (kind === "嵌套循环") set(input, "before.facts.episodes.0.self", input.before);
        else if (kind === "过深") {
            let nested: unknown = null;
            for (let i = 0; i < 20; i++) nested = { nested };
            set(input, "deep", nested);
        } else if (kind === "稀疏超大数组")
            set(input, "before.facts.episodes", new Array(10_000_000));
        else if (kind === "组合过大") set(input, "bulk", Array(1000).fill(Array(1000).fill(null)));
        else if (kind === "超长字符串") set(input, "huge", "x".repeat(513));
        else if (kind === "symbol")
            Object.defineProperty(input, Symbol(secret), { value: true, enumerable: true });
        else if (kind === "隐藏字段")
            Object.defineProperty(input, "privateValue", { value: secret });
        else Object.defineProperty(input.before.facts.episodes, "privateValue", { value: secret });
        blocked(input, "invalid-input");
    });
    it.each(["普通对象", "短数组", "Date"])(
        "有限宽属性样例被拒绝：%s，不宣称任意对象资源硬上限",
        (kind) => {
            const input = fixture();
            const target =
                kind === "普通对象"
                    ? input
                    : kind === "短数组"
                      ? input.before.facts.episodes
                      : input.now;
            // 固定 4096 个属性，在隔离进程的堆/期限约束内验证；不是无限宽输入的资源证明。
            for (let index = 0; index < 4096; index++)
                Object.defineProperty(target, `extra${index}`, { value: null, enumerable: true });
            blocked(input, "invalid-input");
        },
    );
    it("成功、业务阻断、结构错误和内部异常均不回显敏感原文/错误", () => {
        const input = fixture();
        input.recommendation.scopeAtCheck.binding.title = secret;
        both(input, "scope.binding.title", secret);
        both(input, "facts.binding.title", secret);
        consistent(input);
        input.recommendation.check.errorCode = secret;
        blocked(input, "candidate-not-pause");
        set(input, "unexpectedSecret", `https://fixture.invalid/${secret}`);
        blocked(input, "invalid-input");
        const invalidDate = fixture();
        set(invalidDate, "now", Object.create(Date.prototype));
        expect(blocked(invalidDate, "invalid-input").reasons).toEqual(["invalid-input"]);
    });
    it("静态 import 仅允许纯模块；不导入 DB/NAS/编排/环境，模块加载和求值不触网", async () => {
        // Vite 的源码资产导入只检查被测源文件，不读取实际环境/秘密文件。
        const { default: source } = await import(
            "../services/rss-lifecycle-preflight.ts?raw" as string
        );
        expect(typeof source).toBe("string");
        const imports = [...(source as string).matchAll(/\bfrom\s*["']([^"']+)["']/g)].map(
            (match) => match[1],
        );
        expect(imports.sort()).toEqual(
            [
                "node:util/types",
                "zod",
                "./rss-filter.js",
                "./rss-lifecycle-rules.js",
                "./rss-lifecycle-planning-rules.js",
            ].sort(),
        );
        expect(source).not.toMatch(
            /\b(?:process|fetch|setTimeout|setInterval|isRssLifecycleWorkerEnabled)\b|Date\.now|new Date\(\s*\)|\b(?:import|require)\s*\(/,
        );
        const network = vi.fn((): never => {
            throw new Error("禁止网络");
        });
        vi.stubGlobal("fetch", network);
        try {
            vi.resetModules();
            const isolated = await import("../services/rss-lifecycle-preflight.js");
            const passed = isolated.evaluateRssLifecyclePreflight(fixture());
            expect(passed.outcome).toBe("offline-consistent-only");
            const input = fixture();
            input.before.policy.enabled = false;
            expect(isolated.evaluateRssLifecyclePreflight(input).outcome).toBe("blocked");
            expect(isolated.evaluateRssLifecyclePreflight(null).reasons).toEqual(["invalid-input"]);
            expect(network).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
        }
    });
});
