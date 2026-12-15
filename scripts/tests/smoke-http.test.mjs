import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { verifySmokeHttp } from "../verify-smoke-http.mjs";

const mapPath = "/assets/index-synthetic.js.map";
const urls = [
    "http://web/",
    "http://api:3001/health",
    "http://web/api/rss/manual-pause",
    `http://web${mapPath}`,
];
const statuses = [200, 200, 401, 404];

function response(index, status = statuses[index]) {
    return new Response(index === 0 ? "<title>MediaDash</title>" : '{"ok":true}', {
        status,
        headers: { "content-type": index === 0 ? "text/html; charset=utf-8" : "application/json" },
    });
}

function fakeFetch(change = (reply) => reply) {
    const calls = [];
    return {
        calls,
        request: async (url, options) => {
            const index = calls.length;
            calls.push({ url, options });
            return change(response(index), index);
        },
    };
}

test("checks only four fixed read-only URLs without credentials or redirects", async () => {
    const mock = fakeFetch();
    await verifySmokeHttp(mapPath, mock.request);
    assert.deepEqual(
        mock.calls.map((call) => call.url),
        urls,
    );
    for (const { options } of mock.calls) {
        assert.deepEqual(Object.keys(options).sort(), [
            "credentials",
            "method",
            "redirect",
            "signal",
        ]);
        assert.equal(options.method, "GET");
        assert.equal(options.redirect, "error");
        assert.equal(options.credentials, "omit");
        assert.ok(options.signal instanceof AbortSignal);
        assert.equal(options.signal.aborted, false);
    }
});

test("rejects missing, external, traversing or malformed map paths before any request", async () => {
    for (const path of [
        undefined,
        null,
        "",
        "https://example.invalid/a.map",
        "//example.invalid/a.map",
        "/assets/../a.map",
        "/assets/%2e%2e/a.map",
        "/assets/.map",
        "/assets/a.js",
        "/assets/a.map?token=synthetic",
        "/assets/a.map#fragment",
        "/assets/a.map\n",
        "/assets/a\r.map",
        "/assets/sub/a.map",
        "/assets/a\\b.map",
        123,
    ]) {
        const mock = fakeFetch();
        await assert.rejects(verifySmokeHttp(path, mock.request));
        assert.equal(mock.calls.length, 0);
    }
});

for (let index = 0; index < urls.length; index++) {
    test(`fails closed at check ${index + 1} on every unexpected status without retry`, async () => {
        for (const status of [200, 201, 301, 302, 307, 401, 403, 404, 500]) {
            if (status === statuses[index]) continue;
            const mock = fakeFetch((reply, i) => (i === index ? response(i, status) : reply));
            await assert.rejects(verifySmokeHttp(mapPath, mock.request));
            assert.equal(mock.calls.length, index + 1);
        }
    });
}

test("rejects redirected success responses", async () => {
    const mock = fakeFetch((reply) => {
        Object.defineProperty(reply, "redirected", { value: true });
        return reply;
    });
    await assert.rejects(verifySmokeHttp(mapPath, mock.request));
    assert.equal(mock.calls.length, 1);
});

test("requires HTML with the application title rather than a login or fallback page", async () => {
    for (const [body, type] of [
        ["<title>Sign in</title>", "text/html"],
        ["MediaDash", "text/html"],
        ["<title>MediaDash</title>", "text/plain"],
    ]) {
        const mock = fakeFetch((reply, i) =>
            i === 0 ? new Response(body, { headers: { "content-type": type } }) : reply,
        );
        await assert.rejects(verifySmokeHttp(mapPath, mock.request));
        assert.equal(mock.calls.length, 1);
    }
});

test("requires JSON health with literal ok true", async () => {
    for (const body of [
        '{"ok":false}',
        '{"ok":"true"}',
        "{}",
        "null",
        "<title>MediaDash</title>",
    ]) {
        const mock = fakeFetch((reply, i) =>
            i === 1
                ? new Response(body, { headers: { "content-type": "application/json" } })
                : reply,
        );
        await assert.rejects(verifySmokeHttp(mapPath, mock.request));
        assert.equal(mock.calls.length, 2);
    }
    const mock = fakeFetch((reply, i) => {
        if (i === 1) reply.headers.set("content-type", "text/html");
        return reply;
    });
    await assert.rejects(verifySmokeHttp(mapPath, mock.request));
});

test("transport or body read failure stops immediately without retry", async () => {
    for (let failAt = 0; failAt < urls.length; failAt++) {
        const mock = fakeFetch((reply, i) => {
            if (i === failAt) throw new Error("synthetic-private-transport-error");
            return reply;
        });
        await assert.rejects(verifySmokeHttp(mapPath, mock.request));
        assert.equal(mock.calls.length, failAt + 1);
    }
    const mock = fakeFetch((reply) => {
        reply.text = async () => {
            throw new Error("synthetic-body-failure");
        };
        return reply;
    });
    await assert.rejects(verifySmokeHttp(mapPath, mock.request));
    assert.equal(mock.calls.length, 1);
});

test("cancels unread denial and failure bodies", async () => {
    for (const failAt of [null, 0, 1, 2, 3]) {
        const cancelled = [];
        const mock = fakeFetch((reply, i) => {
            if (i === failAt) reply = response(i, 500);
            const cancel = reply.body.cancel.bind(reply.body);
            reply.body.cancel = async () => {
                cancelled.push(i);
                await cancel();
            };
            return reply;
        });
        if (failAt === null) {
            await verifySmokeHttp(mapPath, mock.request);
            assert.deepEqual(cancelled, [2, 3]);
        } else {
            await assert.rejects(verifySmokeHttp(mapPath, mock.request));
            assert.ok(cancelled.includes(failAt));
        }
    }
});

test("aborts a stalled request within the per-request deadline", { timeout: 8_000 }, async () => {
    // Keep the event loop alive: AbortSignal.timeout alone uses an unref'd timer in Node.
    const keepAlive = setInterval(() => {}, 1_000);
    let calls = 0;
    try {
        await assert.rejects(
            verifySmokeHttp(mapPath, (_url, { signal }) => {
                calls++;
                return new Promise((_, reject) => {
                    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
                });
            }),
            { name: "TimeoutError" },
        );
        assert.equal(calls, 1);
    } finally {
        clearInterval(keepAlive);
    }
});

function cli(prefix, args = ["--run", mapPath]) {
    const cwd = mkdtempSync(join(tmpdir(), "rss-smoke-http-"));
    try {
        const script = readFileSync(new URL("../verify-smoke-http.mjs", import.meta.url), "utf8");
        const runtimeArgs = process.versions.bun ? ["-"] : ["--input-type=module", "-"];
        return spawnSync(process.execPath, [...runtimeArgs, ...args], {
            input: prefix + "\n" + script,
            encoding: "utf8",
            cwd,
            timeout: 10_000,
            env: { PATH: process.env.PATH, HOME: cwd, LANG: "C.UTF-8" },
        });
    } finally {
        rmSync(cwd, { recursive: true, force: true });
    }
}

test("stdin CLI succeeds only after all contracts pass", () => {
    const result = cli(`
        globalThis.fetch = async (url) => {
            const status = url.endsWith('.map') ? 404 : url.endsWith('manual-pause') ? 401 : 200;
            return new Response(url === 'http://web/' ? '<title>MediaDash</title>' : '{"ok":true}', {
                status, headers: {'content-type': url === 'http://web/' ? 'text/html' : 'application/json'}
            });
        };
    `);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "PASS: smoke HTTP contracts");
    assert.equal(result.stderr, "");
});

test("stdin CLI fails without leaking transport errors or response content", () => {
    for (const prefix of [
        'globalThis.fetch = async () => { throw new Error("synthetic-private-secret"); };',
        'globalThis.fetch = async () => new Response("synthetic-private-secret", {status: 500});',
    ]) {
        const result = cli(prefix);
        assert.equal(result.status, 1);
        assert.equal(result.stdout, "");
        assert.equal(result.stderr.trim(), "FAIL: smoke HTTP contracts rejected");
    }
});

test("stdin CLI rejects absent, excess or invalid arguments before fetching", () => {
    for (const args of [
        [],
        ["--wrong", mapPath],
        ["--run"],
        ["--run", mapPath, "extra"],
        ["--run", "https://example.invalid/a.map"],
    ]) {
        const result = cli(
            'globalThis.fetch = async () => { console.log("UNEXPECTED FETCH"); };',
            args,
        );
        assert.equal(result.status, 1);
        assert.equal(result.stdout, "");
        assert.equal(result.stderr.trim(), "FAIL: smoke HTTP contracts rejected");
    }
});
