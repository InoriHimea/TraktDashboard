import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import {
    readManualPauseAvailability,
    readManualPausePreview,
    readManualPauseResult,
} from "../rss-manual-pause";

const token = `v1:${"a".repeat(24)}:bb:${"c".repeat(32)}`;
const preview = () => ({
    taskId: 42,
    enabled: true,
    connectionRevision: 4,
    observedAt: "2026-10-29T00:00:00.000Z",
    expiresAt: "2026-10-29T00:02:00.000Z",
    confirmation: token,
    scope: "whole-task",
    automatic: false,
});
const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("人工暂停API客户端不重试且只调用指定入口", () => {
    it("入口状态使用普通用户凭据和no-store GET", async () => {
        const body = { data: { enabled: false, scope: "whole-task", automatic: false } };
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body)));
        expect(readManualPauseAvailability(await api.rss.getManualPauseAvailability())).toBe(false);
        expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/rss/manual-pause", {
            credentials: "include",
            cache: "no-store",
            headers: {},
        });
    });
    it("预览一次提交taskId和已载入版本，不发送用户或NAS凭据", async () => {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: preview() })));
        expect(
            readManualPausePreview(
                await api.rss.previewManualPause({ taskId: 42, expectedConnectionRevision: 4 }),
                42,
                4,
            ),
        ).toEqual(preview());
        expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/rss/manual-pause/preview", {
            credentials: "include",
            method: "POST",
            cache: "no-store",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ taskId: 42, expectedConnectionRevision: 4 }),
        });
    });
    it("确认只发送不透明确认与两项明确意图", async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    data: {
                        status: "recorded",
                        result: { status: "handler_ack_and_disabled_observed" },
                    },
                }),
            ),
        );
        const body = {
            confirmation: token,
            confirmWholeTask: true,
            acceptGlobalSchedulerRebuild: true,
        } as const;
        expect(readManualPauseResult(await api.rss.confirmManualPause(body))).toEqual({
            kind: "observedDisabled",
            historical: false,
            blocked: false,
        });
        expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/rss/manual-pause/confirm", {
            credentials: "include",
            method: "POST",
            cache: "no-store",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
    });
    it.each([400, 401, 403, 409, 502, 503])("HTTP %s不自动重试", async (status) => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ error: "受控失败" }), { status }),
        );
        await expect(
            api.rss.confirmManualPause({
                confirmation: token,
                confirmWholeTask: true,
                acceptGlobalSchedulerRebuild: true,
            }),
        ).rejects.toMatchObject({ status });
        expect(fetchMock).toHaveBeenCalledOnce();
    });
    it("网络异常不重试、不刷新确认", async () => {
        fetchMock.mockRejectedValueOnce(new Error("synthetic network failure"));
        await expect(
            api.rss.confirmManualPause({
                confirmation: token,
                confirmWholeTask: true,
                acceptGlobalSchedulerRebuild: true,
            }),
        ).rejects.toThrow();
        expect(fetchMock).toHaveBeenCalledOnce();
    });
});

describe("显示协议严格校验，不把任意响应当执行资格", () => {
    it.each([
        null,
        {},
        { data: null },
        { data: { enabled: true, scope: "whole-task", automatic: true } },
        { data: { enabled: "true", scope: "whole-task", automatic: false } },
        { data: { enabled: true, scope: "season", automatic: false } },
        {
            data: {
                enabled: true,
                scope: "whole-task",
                automatic: false,
                raw: "SYNTHETIC_PRIVATE",
            },
        },
    ])("拒绝畸形入口状态 %#", (value) =>
        expect(() => readManualPauseAvailability(value)).toThrow(
            "RSS_MANUAL_PAUSE_RESPONSE_INVALID",
        ),
    );
    it.each([
        { taskId: 41 },
        { taskId: "42" },
        { connectionRevision: 5 },
        { enabled: "true" },
        { scope: "season" },
        { automatic: true },
        { observedAt: "2026-02-31T00:00:00.000Z" },
        { expiresAt: "2026-10-29T00:02:00.001Z" },
        { confirmation: null },
        { confirmation: "plaintext" },
        { confirmation: `v1:${"a".repeat(24)}:b:${"c".repeat(32)}` },
        { confirmation: `v1:${"a".repeat(24)}:${"b".repeat(24_000)}:${"c".repeat(32)}` },
        { privateFeed: "SYNTHETIC_PRIVATE" },
        { enabled: false },
    ])("拒绝预览字段冲突 %#", (extra) =>
        expect(() => readManualPausePreview({ data: { ...preview(), ...extra } }, 42, 4)).toThrow(
            "RSS_MANUAL_PAUSE_RESPONSE_INVALID",
        ),
    );
    it("允许已停用的非执行观察", () => {
        const value = { ...preview(), enabled: false, confirmation: null, expiresAt: null };
        expect(readManualPausePreview({ data: value }, 42, 4)).toEqual(value);
    });
    it.each([
        { status: "success" },
        { status: "storage_uncertain", phase: ["claim"] },
        { status: "not_started", code: "UNKNOWN" },
        { status: "recorded", result: { status: "started" } },
        {
            status: "recorded",
            result: { status: "uncertain", phase: "post", code: "READBACK_FAILED" },
        },
        { status: "recorded", result: { status: "not_attempted", code: "POST_EXCEPTION" } },
        {
            status: "recorded",
            result: { status: "handler_ack_and_disabled_observed", private: "SYNTHETIC_PRIVATE" },
        },
        { status: "historical_replay", record: null },
        {
            status: "historical_replay",
            record: { status: "handler_ack_and_disabled_observed" },
            raw: "SYNTHETIC_PRIVATE",
        },
    ])("拒绝畸形结果 %#", (value) =>
        expect(() => readManualPauseResult({ data: value })).toThrow(
            "RSS_MANUAL_PAUSE_RESPONSE_INVALID",
        ),
    );
    it.each([
        "PAUSE_NOT_OPTED_IN",
        "SCHEDULER_REBUILD_NOT_ACCEPTED",
        "INVALID_INPUT",
        "OPERATION_KEY_MISMATCH",
        "TARGET_HELD",
        "JOURNAL_UNAVAILABLE",
    ])("解释未开始代码%s", (code) => {
        expect(readManualPauseResult({ data: { status: "not_started", code } }).kind).toBe(
            ["TARGET_HELD", "OPERATION_KEY_MISMATCH"].includes(code) ? "targetHeld" : "notStarted",
        );
    });
    it.each([
        "PAUSE_NOT_OPTED_IN",
        "SCHEDULER_REBUILD_NOT_ACCEPTED",
        "INVALID_INPUT",
        "PRE_READ_FAILED",
        "TARGET_NOT_UNIQUE",
        "TARGET_UNSUPPORTED",
        "SNAPSHOT_MISMATCH",
    ])("解释未执行代码%s", (code) => {
        expect(
            readManualPauseResult({
                data: { status: "recorded", result: { status: "not_attempted", code } },
            }),
        ).toEqual({
            kind: code === "PAUSE_NOT_OPTED_IN" ? "expired" : "notAttempted",
            historical: false,
            blocked: false,
        });
    });
    it.each([
        { status: "uncertain", phase: "post", code: "POST_EXCEPTION" },
        { status: "uncertain", phase: "post", code: "ACK_UNACCEPTED" },
        { status: "uncertain", phase: "readback", code: "READBACK_FAILED" },
        { status: "uncertain", phase: "readback", code: "READBACK_MISMATCH" },
        { status: "uncertain", phase: "unknown", code: "ADAPTER_EXCEPTION" },
    ])("不确定结果%#阻止新尝试", (outcome) => {
        expect(readManualPauseResult({ data: { status: "recorded", result: outcome } })).toEqual({
            kind: "uncertain",
            historical: false,
            blocked: true,
        });
        expect(
            readManualPauseResult({ data: { status: "historical_replay", record: outcome } }),
        ).toEqual({ kind: "uncertain", historical: true, blocked: true });
    });
});
