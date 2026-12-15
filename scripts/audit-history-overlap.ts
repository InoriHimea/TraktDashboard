import { Buffer } from "node:buffer";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import process from "node:process";
import { TextDecoder } from "node:util";
import {
    MAX_HISTORY_AUDIT_BYTES,
    runHistoryOverlapAudit,
} from "../apps/api/src/services/history-overlap-audit.js";

function readInput(path: string): string {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const before = fstatSync(fd, { bigint: true });
        if (!before.isFile()) throw new Error("audit-input-not-regular-file");
        if (before.size > BigInt(MAX_HISTORY_AUDIT_BYTES)) throw new Error("audit-input-too-large");
        const buffer = Buffer.alloc(MAX_HISTORY_AUDIT_BYTES + 1);
        let length = 0;
        while (length < buffer.length) {
            const read = readSync(fd, buffer, length, buffer.length - length, null);
            if (read === 0) break;
            length += read;
        }
        if (length > MAX_HISTORY_AUDIT_BYTES) throw new Error("audit-input-too-large");
        const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length));
        const after = fstatSync(fd, { bigint: true });
        if (
            before.size !== after.size ||
            before.mtimeNs !== after.mtimeNs ||
            before.ctimeNs !== after.ctimeNs
        ) {
            throw new Error("audit-input-changed");
        }
        return text;
    } finally {
        closeSync(fd);
    }
}

if (import.meta.main) {
    const result = runHistoryOverlapAudit(process.argv.slice(2), readInput);
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    process.exitCode = result.exitCode;
}
