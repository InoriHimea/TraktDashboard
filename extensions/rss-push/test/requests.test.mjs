import test from "node:test";
import assert from "node:assert/strict";
import { buildPushInput } from "../core/rss.mjs";
import {
    createOperation,
    expireOperation,
    finishOperation,
    parsePushResult,
    requestDash,
    RequestError,
    REQUEST_TTL_MS,
    retryOperation,
} from "../core/requests.mjs";
import { FORM, jsonResponse, ORIGIN, TEMPLATES, TOKEN, UUID } from "./helpers.mjs";

const config = { origin: ORIGIN, token: TOKEN, allowLocalHttp: false };
const input = () => buildPushInput(FORM, TEMPLATES, UUID);
const result = (status = "draft", error = null) => ({
    draftId: 42,
    status,
    remoteTaskId: status === "created-disabled" ? 7 : null,
    error,
});

test("GET / POST 只使用完整 configured origin 与固定路径，omit cookies、no-referrer、拒绝重定向", async () => {
    const calls = [];
    const fetchImpl = async (url, options) => {
        calls.push({ url, options });
        return jsonResponse({ data: options.method === "POST" ? result() : TEMPLATES }, 200, {
            url,
        });
    };
    await requestDash(config, "templates", { fetchImpl });
    await requestDash(config, "push", { body: input(), fetchImpl });
    assert.deepEqual(
        calls.map((call) => call.url),
        [`${ORIGIN}/rss-extension/templates`, `${ORIGIN}/rss-extension/push`],
    );
    for (const { options } of calls) {
        assert.equal(options.credentials, "omit");
        assert.equal(options.redirect, "error");
        assert.equal(options.referrerPolicy, "no-referrer");
        assert.equal(options.cache, "no-store");
        assert.equal(options.headers.Authorization, `Bearer ${TOKEN}`);
        assert.equal(
            Object.keys(options.headers).some((key) => /cookie/iu.test(key)),
            false,
        );
        assert.ok(options.signal instanceof AbortSignal);
    }
    assert.deepEqual(JSON.parse(calls[1].options.body), input());
    assert.equal(Object.hasOwn(calls[0].options, "body"), false);
});

test("配置中的任意路径 / 公网 HTTP / 错 token / 任意 action 在 fetch 前拒绝", async () => {
    let calls = 0;
    const fetchImpl = async () => {
        calls += 1;
        return jsonResponse({ data: TEMPLATES });
    };
    await assert.rejects(
        requestDash({ ...config, origin: `${ORIGIN}/steal` }, "templates", { fetchImpl }),
    );
    await assert.rejects(
        requestDash(
            { ...config, origin: "http://public.test", allowLocalHttp: true },
            "templates",
            { fetchImpl },
        ),
    );
    await assert.rejects(
        requestDash({ ...config, token: "NAS password" }, "templates", { fetchImpl }),
    );
    await assert.rejects(requestDash(config, "https://evil.test", { fetchImpl }));
    await assert.rejects(requestDash(config, "templates", { fetchImpl, body: input() }));
    assert.equal(calls, 0);
});

test("防御性核对响应 URL / redirected，即使伪 fetch 无视 redirect:error 也不报告成功", async () => {
    for (const overrides of [
        { redirected: true },
        { url: "https://evil.test/rss-extension/push" },
        { url: `${ORIGIN}/arbitrary` },
        { type: "opaqueredirect" },
    ]) {
        await assert.rejects(
            requestDash(config, "push", {
                body: input(),
                fetchImpl: async () => jsonResponse({ data: result() }, 200, overrides),
            }),
            (error) =>
                error instanceof RequestError &&
                error.code === "REDIRECT_BLOCKED" &&
                error.disposition === "uncertain",
        );
    }
});

for (const [status, disposition] of [
    [401, "failed"],
    [403, "failed"],
    [400, "failed"],
    [404, "failed"],
    [408, "retryable"],
    [409, "uncertain"],
    [429, "retryable"],
    [500, "retryable"],
    [504, "retryable"],
]) {
    test(`HTTP ${status} 不伪报成功，保留正确的 ${disposition} 状态`, async () => {
        await assert.rejects(
            requestDash(config, "push", {
                body: input(),
                fetchImpl: async () =>
                    jsonResponse({ error: "private details must not leak" }, status),
            }),
            (error) =>
                error instanceof RequestError &&
                error.disposition === disposition &&
                !error.message.includes("private details"),
        );
    });
}

test("超时仅一次 fetch，结果 retryable；人工重试沿用完全相同的 requestId 与 body", async () => {
    let calls = 0;
    const fetchImpl = (url, { signal }) =>
        new Promise((resolve, reject) => {
            calls += 1;
            signal.addEventListener(
                "abort",
                () => reject(new DOMException("Aborted", "AbortError")),
                { once: true },
            );
        });
    const operation = createOperation(input(), ORIGIN, 1000);
    let timeout;
    try {
        await requestDash(config, "push", { body: operation.input, fetchImpl, timeoutMs: 5 });
    } catch (error) {
        timeout = error;
    }
    assert.equal(timeout.code, "TIMEOUT");
    assert.equal(calls, 1);
    const failed = finishOperation(operation, { error: timeout });
    const retry = retryOperation(failed, 1001);
    assert.equal(retry.requestId, UUID);
    assert.equal(retry.input.requestId, UUID);
    assert.equal(retry.attempt, 2);
    assert.deepEqual(retry.input, operation.input);
    assert.equal(operation.attempt, 1);
});

test("2xx 响应破损 / 超大 / 缺字段是 uncertain，不自动重新创建", async () => {
    for (const response of [
        new Response("<html>login</html>"),
        new Response("x".repeat(512001)),
        jsonResponse({}),
        jsonResponse({ data: { draftId: 42, status: "draft" } }),
    ]) {
        await assert.rejects(
            requestDash(config, "push", { body: input(), fetchImpl: async () => response }),
            (error) => error instanceof RequestError && error.disposition === "uncertain",
        );
    }
});

test("uncertain / submitting 禁止重试；failed 不当成功；完成后不留 feed", () => {
    for (const status of [
        "uncertain",
        "submitting",
        "failed",
        "draft",
        "ready",
        "created-disabled",
    ]) {
        const operation = createOperation(input(), ORIGIN, 1000);
        const finished = finishOperation(operation, {
            result: parsePushResult({ data: result(status) }),
        });
        assert.equal(
            finished.status,
            ["uncertain", "submitting"].includes(status)
                ? "uncertain"
                : status === "failed"
                  ? "failed"
                  : "succeeded",
        );
        assert.equal(finished.input, null);
        assert.throws(() => retryOperation(finished, 1001));
    }
});

test("原始服务端 error（可能含 RSS token）不回显、不持久化；矛盾结果不伪报成功", () => {
    const parsed = parsePushResult({ data: result("draft", `error ${FORM.feedUrl} ${TOKEN}`) });
    assert.equal(JSON.stringify(parsed).includes("private_feed_marker"), false);
    assert.equal(JSON.stringify(parsed).includes(TOKEN), false);
    assert.equal(
        finishOperation(createOperation(input(), ORIGIN, 1000), { result: parsed }).status,
        "uncertain",
    );
});

test("30分钟后清理私有 RSS，保留 uncertain 阻挡记录而非自动产生新 ID", () => {
    const operation = finishOperation(createOperation(input(), ORIGIN, 1000), {
        error: new RequestError("TIMEOUT", "timeout", "retryable"),
    });
    assert.equal(expireOperation(operation, 1000 + REQUEST_TTL_MS - 1), operation);
    const expired = expireOperation(operation, 1000 + REQUEST_TTL_MS);
    assert.equal(expired.status, "uncertain");
    assert.equal(expired.input, null);
    assert.equal(expired.requestId, UUID);
    assert.equal(JSON.stringify(expired).includes("private_feed_marker"), false);
    assert.throws(() => retryOperation(expired, 1000 + REQUEST_TTL_MS));
});
