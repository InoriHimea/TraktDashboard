import { Buffer } from "node:buffer";
import { auditHistoryOverlaps } from "./history-overlap.js";

export const MAX_HISTORY_AUDIT_BYTES = 1_048_576;
const usage =
    "用法：bun --no-env-file scripts/audit-history-overlap.ts --input <审计输入.json>\n仅离线只读诊断；无连接、刷新、同步或执行删除功能。退出码2表示输入覆盖不完整。\n";
const safeErrors = new Set([
    "invalid-audit-input",
    "invalid-audit-range",
    "duplicate-record-id",
    "invalid-audit-scope",
    "invalid-session-interval",
    "event-outside-audit-range",
    "audit-input-too-large",
    "audit-input-changed",
    "audit-input-not-regular-file",
]);

export function runHistoryOverlapAudit(args: string[], readInput: (path: string) => string) {
    if (args.length === 1 && args[0] === "--help")
        return { exitCode: 0, stdout: usage, stderr: "" };
    if (args.length !== 2 || args[0] !== "--input" || !args[1] || !args[1].endsWith(".json")) {
        return { exitCode: 1, stdout: "", stderr: usage };
    }
    try {
        const text = readInput(args[1]);
        if (
            text.length > MAX_HISTORY_AUDIT_BYTES ||
            Buffer.byteLength(text, "utf8") > MAX_HISTORY_AUDIT_BYTES
        ) {
            throw new Error("audit-input-too-large");
        }
        const report = auditHistoryOverlaps(JSON.parse(text));
        return {
            exitCode: report.status === "incomplete" ? 2 : 0,
            stdout: JSON.stringify(report, null, 2) + "\n",
            stderr: "",
        };
    } catch (error) {
        const code =
            error instanceof Error && safeErrors.has(error.message)
                ? error.message
                : "input-read-or-json-failed";
        return { exitCode: 1, stdout: "", stderr: `审计失败（${code}）；未执行修复或写入历史。\n` };
    }
}
