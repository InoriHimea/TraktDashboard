import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../../../..");
const read = (name: string) => readFileSync(resolve(root, name), "utf8");

describe("PostgreSQL disconnect patch packaging", () => {
    it("binds the exact driver version and patch bytes in the pnpm lockfile", () => {
        const manifest = JSON.parse(read("package.json"));
        const patchPath = manifest.pnpm.patchedDependencies["postgres@3.4.9"];
        expect(patchPath).toBe("patches/postgres@3.4.9.patch");
        const patch = read(patchPath);
        const hash = createHash("sha256").update(patch).digest("hex");
        expect(read("pnpm-lock.yaml")).toContain(
            `patchedDependencies:\n  postgres@3.4.9:\n    hash: ${hash}\n    path: ${patchPath}\n`,
        );
        expect(patch).toContain("diff --git a/src/index.js b/src/index.js");
        expect(patch).toContain("diff --git a/cjs/src/index.js b/cjs/src/index.js");
    });

    it.each(["apps/api/Dockerfile", "apps/web/Dockerfile"])(
        "%s copies the patch before the frozen dependency install",
        (file) => {
            const dockerfile = read(file);
            const copy = dockerfile.indexOf("COPY patches/ ./patches/");
            const install = dockerfile.indexOf("pnpm install --frozen-lockfile");
            expect(copy).toBeGreaterThanOrEqual(0);
            expect(install).toBeGreaterThan(copy);
        },
    );
});
