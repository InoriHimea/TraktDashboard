import { pathToFileURL } from "node:url";

const failure = "Smoke HTTP contract rejected";

export async function verifySmokeHttp(sourceMapPath, request = globalThis.fetch) {
    // Only a file actually found in this run's web image; never accept an arbitrary URL.
    if (
        typeof sourceMapPath !== "string" ||
        !/^\/assets\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.map$/.test(sourceMapPath) ||
        /[\r\n]/.test(sourceMapPath)
    ) {
        throw new Error(failure);
    }
    const checks = [
        ["http://web/", 200, "spa"],
        ["http://api:3001/health", 200, "health"],
        ["http://web/api/rss/manual-pause", 401, null],
        [`http://web${sourceMapPath}`, 404, null],
    ];
    for (const [url, status, content] of checks) {
        const response = await request(url, {
            method: "GET",
            redirect: "error",
            credentials: "omit",
            signal: AbortSignal.timeout(5_000),
        });
        try {
            if (response.status !== status || response.redirected) throw new Error(failure);
            const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
            if (content === "spa") {
                if (
                    type !== "text/html" ||
                    !/<title>\s*MediaDash\s*<\/title>/i.test(await response.text())
                ) {
                    throw new Error(failure);
                }
            } else if (content === "health") {
                if (type !== "application/json" || (await response.json())?.ok !== true) {
                    throw new Error(failure);
                }
            }
        } finally {
            if (!response.bodyUsed) await response.body?.cancel();
        }
    }
}

if (
    process.argv[1] === "-" ||
    (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
) {
    try {
        if (process.argv.length !== 4 || process.argv[2] !== "--run") throw new Error(failure);
        await verifySmokeHttp(process.argv[3]);
        console.log("PASS: smoke HTTP contracts");
    } catch {
        // Do not print response bodies, URLs, environment or transport errors.
        console.error("FAIL: smoke HTTP contracts rejected");
        process.exitCode = 1;
    }
}
