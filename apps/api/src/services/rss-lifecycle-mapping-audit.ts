import { evaluateRssLifecycleMapping } from "./rss-lifecycle-mapping.js";

export const MAX_RSS_MAPPING_AUDIT_BYTES = 65_536;

const usage = [
    "用法：",
    "  bun --no-env-file --no-install scripts/audit-rss-mapping.ts --input <材料.json>",
    "  bun --no-env-file --no-install scripts/audit-rss-mapping.ts --help",
    "仅接受显式本地普通 .json 文件；最多 65536 字节，严格 UTF-8。",
    "输入须为 TD-023 原始紧凑 wire；不去 BOM、空白或尾换行，不修复或重建材料。",
    "仅离线只读诊断，不采集环境、不连接远端、不提供执行能力。",
    "退出码：0=本地材料一致，不证明真实、新鲜、完整或获准执行；2=材料缺口；",
    "1=参数、读取/解码或 invalid-input。--help 退出 0，仅显示帮助，不作材料诊断。",
    "",
].join("\n");

const argumentError = "参数错误（invalid-cli-arguments）。使用 --help 查看用法；未读取输入。\n";
const readError =
    "读取失败（input-read-or-decode-failed）。输入须为稳定的普通 .json 文件、" +
    "严格 UTF-8，且不超过 65536 字节；未执行变更。\n";

type AuditResult = {
    exitCode: 0 | 1 | 2;
    stdout: string;
    stderr: string;
};

export function runRssLifecycleMappingAudit(
    args: readonly string[],
    readInput: (path: string) => string,
): AuditResult {
    if (args.length === 1 && args[0] === "--help") {
        return { exitCode: 0, stdout: usage, stderr: "" };
    }

    const path = args[1];
    if (
        args.length !== 2 ||
        args[0] !== "--input" ||
        !path ||
        path.includes("\0") ||
        !path.endsWith(".json") ||
        /^[A-Za-z][A-Za-z0-9+.-]*:/.test(path)
    ) {
        return { exitCode: 1, stdout: "", stderr: argumentError };
    }

    let text: string;
    try {
        text = readInput(path);
    } catch {
        return { exitCode: 1, stdout: "", stderr: readError };
    }

    const report = evaluateRssLifecycleMapping(text);
    const exitCode =
        report.outcome === "offline-mapping-material-consistent-only"
            ? 0
            : report.outcome === "mapping-material-gaps"
              ? 2
              : 1;
    return {
        exitCode,
        stdout: JSON.stringify(report, null, 2) + "\n",
        stderr: "",
    };
}
