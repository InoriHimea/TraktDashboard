import { InputError, dashEndpoint, validateDashOrigin, validateOpaqueToken } from "./urls.mjs";

export class RequestError extends Error {
    constructor(code, message, disposition = "failed") {
        super(message);
        this.name = "RequestError";
        this.code = code;
        this.disposition = disposition;
    }
}

const RESULT_STATUSES = new Set([
    "draft",
    "ready",
    "submitting",
    "created-disabled",
    "uncertain",
    "failed",
]);

export function parsePushResult(envelope) {
    const data = envelope?.data;
    if (
        !data ||
        !Number.isSafeInteger(data.draftId) ||
        data.draftId < 1 ||
        !RESULT_STATUSES.has(data.status) ||
        !(
            data.remoteTaskId === null ||
            (Number.isSafeInteger(data.remoteTaskId) && data.remoteTaskId > 0)
        ) ||
        !(data.error === null || typeof data.error === "string")
    ) {
        throw new RequestError(
            "INVALID_RESULT",
            "Dash 响应无法确认是否已落库。请到 RSS 页面核对；不会自动重发。",
            "uncertain",
        );
    }
    // 后端错误详情可能含 RSS 私有 query，不把原始 error 持久化或显示在 popup。
    return {
        draftId: data.draftId,
        status: data.status,
        remoteTaskId: data.remoteTaskId,
        error: data.error ? "Dash 返回任务失败详情，请在 Dash 核对。" : null,
    };
}

export async function requestDash(
    config,
    action,
    { body, fetchImpl = globalThis.fetch, timeoutMs = 15000, signal } = {},
) {
    const origin = validateDashOrigin(config.origin, { allowLocalHttp: config.allowLocalHttp });
    const token = validateOpaqueToken(config.token);
    const url = dashEndpoint(origin, action);
    if ((action === "push" && !body) || (action === "templates" && body !== undefined)) {
        throw new InputError("INVALID_REQUEST", "请求参数不符合固定接口。");
    }
    const controller = new AbortController();
    let timedOut = false;
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) controller.abort();
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeoutMs);
    try {
        const response = await fetchImpl(url, {
            method: action === "push" ? "POST" : "GET",
            headers: {
                Authorization: `Bearer ${token}`,
                Accept: "application/json",
                ...(body ? { "Content-Type": "application/json" } : {}),
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
            credentials: "omit",
            redirect: "error",
            referrerPolicy: "no-referrer",
            cache: "no-store",
            signal: controller.signal,
        });
        if (
            response.redirected ||
            response.type === "opaqueredirect" ||
            (response.url && response.url !== url)
        ) {
            throw new RequestError(
                "REDIRECT_BLOCKED",
                "拒绝接口重定向。请核对 Dash origin；不会向另一地址发送配对 token。",
                action === "push" ? "uncertain" : "failed",
            );
        }
        if (!response.ok) {
            const status = response.status;
            if (status === 401 || status === 403) {
                throw new RequestError(
                    "PAIRING_REJECTED",
                    "Dash 拒绝配对或权限不足。请核对受限 token 是否已过期、撤销或未授权此来源。",
                );
            }
            if (status === 409) {
                throw new RequestError(
                    "REQUEST_CONFLICT",
                    "Dash 返回请求冲突。请在 RSS 页面核对，不能自动重新创建。",
                    action === "push" ? "uncertain" : "failed",
                );
            }
            const retryable = status === 408 || status === 429 || status >= 500;
            throw new RequestError(
                "HTTP_ERROR",
                `Dash 返回 HTTP ${status}，没有确认成功。${retryable && action === "push" ? "可使用相同请求 ID 手动重试。" : ""}`,
                retryable && action === "push" ? "retryable" : "failed",
            );
        }
        let envelope;
        try {
            const raw = await response.text();
            if (raw.length > 512000) throw new Error("too large");
            envelope = JSON.parse(raw);
        } catch (error) {
            if (controller.signal.aborted) throw error;
            throw new RequestError(
                "INVALID_JSON",
                "Dash 响应不是有效的小型 JSON，未确认成功。请到 RSS 页面核对。",
                action === "push" ? "uncertain" : "failed",
            );
        }
        return action === "push" ? parsePushResult(envelope) : envelope;
    } catch (error) {
        if (error instanceof InputError || error instanceof RequestError) throw error;
        const message =
            action === "templates"
                ? "模板请求未完成（网络错误、超时或重定向被阻止），请核对配对并手动重新获取。"
                : timedOut
                  ? "请求超时，服务端可能已收到。不会自动重发；手动重试会保留原请求 ID。"
                  : "网络请求未确认成功（也可能是重定向被阻止）。不会自动重发；推送重试会保留原请求 ID。";
        throw new RequestError(
            timedOut ? "TIMEOUT" : "NETWORK_ERROR",
            message,
            action === "push" ? "retryable" : "failed",
        );
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
    }
}

export const PENDING_TTL_MS = 10 * 60 * 1000;
export const REQUEST_TTL_MS = 30 * 60 * 1000;
export const TEMPLATE_TTL_MS = 10 * 60 * 1000;

export function createOperation(input, origin, now) {
    return {
        requestId: input.requestId,
        origin,
        mode: input.mode,
        input: structuredClone(input),
        status: "sending",
        attempt: 1,
        createdAt: now,
        expiresAt: now + REQUEST_TTL_MS,
        result: null,
        error: null,
    };
}

export function retryOperation(operation, now) {
    if (operation?.status !== "retryable" || !operation.input || now >= operation.expiresAt) {
        throw new InputError(
            "RETRY_BLOCKED",
            "此请求不能重发。请在 Dash 核对；uncertain 状态不会自动或手动重发。",
        );
    }
    return { ...operation, status: "sending", attempt: operation.attempt + 1, error: null };
}

export function finishOperation(operation, { result, error }) {
    if (result) {
        const status =
            result.status === "failed"
                ? "failed"
                : ["uncertain", "submitting"].includes(result.status) || result.error
                  ? "uncertain"
                  : "succeeded";
        return {
            ...operation,
            status,
            input: null,
            result,
            error: status === "failed" ? "Dash 返回 failed；未创建成功，请在 Dash 核对。" : null,
        };
    }
    const status = error?.disposition ?? "uncertain";
    return {
        ...operation,
        status,
        input: status === "retryable" ? operation.input : null,
        error: error instanceof RequestError ? error.message : "无法确认请求结果，请在 Dash 核对。",
    };
}

export function expireOperation(operation, now) {
    if (!operation || now < operation.expiresAt) return operation;
    if (["sending", "retryable"].includes(operation.status)) {
        // 删除私有 RSS，但留下 session 内的阻挡记录，避免过期后无提示地产生新 requestId。
        return {
            ...operation,
            status: "uncertain",
            input: null,
            error: "重试窗口已过期，临时 RSS 已清理。请先在 Dash 核对本次请求，不能重发。",
        };
    }
    return operation.input ? { ...operation, input: null } : operation;
}
