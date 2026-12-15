import { Buffer } from "node:buffer";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import process from "node:process";
import { TextDecoder } from "node:util";
import {
    MAX_RSS_MAPPING_AUDIT_BYTES,
    runRssLifecycleMappingAudit,
} from "../apps/api/src/services/rss-lifecycle-mapping-audit.js";

export function readRssMappingAuditInput(path: string): string {
    if (
        !Number.isInteger(constants.O_RDONLY) ||
        !Number.isInteger(constants.O_NOFOLLOW) ||
        constants.O_NOFOLLOW === 0 ||
        !Number.isInteger(constants.O_NONBLOCK) ||
        constants.O_NONBLOCK === 0
    ) {
        throw new Error("input-read-or-decode-failed");
    }

    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const before = fstatSync(fd, { bigint: true });
        if (
            !before.isFile() ||
            before.size < 0n ||
            before.size > BigInt(MAX_RSS_MAPPING_AUDIT_BYTES)
        ) {
            throw new Error("input-read-or-decode-failed");
        }

        const buffer = Buffer.alloc(MAX_RSS_MAPPING_AUDIT_BYTES + 1);
        let length = 0;
        while (length < buffer.length) {
            const bytesRead = readSync(fd, buffer, length, buffer.length - length, null);
            if (bytesRead === 0) break;
            length += bytesRead;
        }
        if (length > MAX_RSS_MAPPING_AUDIT_BYTES) {
            throw new Error("input-read-or-decode-failed");
        }

        const after = fstatSync(fd, { bigint: true });
        if (
            before.size !== after.size ||
            before.mtimeNs !== after.mtimeNs ||
            before.ctimeNs !== after.ctimeNs ||
            BigInt(length) !== before.size ||
            BigInt(length) !== after.size
        ) {
            throw new Error("input-read-or-decode-failed");
        }

        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
            buffer.subarray(0, length),
        );
    } finally {
        closeSync(fd);
    }
}

if (import.meta.main) {
    const result = runRssLifecycleMappingAudit(process.argv.slice(2), readRssMappingAuditInput);
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    process.exitCode = result.exitCode;
}
