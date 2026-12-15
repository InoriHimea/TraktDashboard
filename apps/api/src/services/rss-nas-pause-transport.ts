import { z } from "zod";
import { validateNasOrigin } from "./rss-http.js";
import { snapshotNasRssTask } from "./rss-nas-task-snapshot.js";
import {
    rssPauseAuthorizationWindowSchema,
    rssPauseAuthorizationSignalSchema,
    type NasRssPauseIntent,
    type NasRssPauseIo,
    type NasRssPauseRequest,
} from "./rss-nas-pause.js";
import { coordinateRssPause, type RssPauseCoordinationResult } from "./rss-pause-coordinator.js";
import type { RssPauseJournal } from "./rss-pause-record.js";

export interface NasRssWebCredentials {
    origin: string;
    sessionCookie: string;
}
export type NasRssHttpPauseRequest = NasRssPauseRequest & { expectedConfigurationDigest: string };

const taskIdSchema = z.number().int().min(1).max(2_147_483_647);
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const inputBindingSchema = z
    .object({ remoteTaskId: taskIdSchema, pauseRequestWire: z.string().min(1).max(65_536) })
    .passthrough();
const requestBindingSchema = z
    .object({ taskId: taskIdSchema, expectedConfigurationDigest: digestSchema })
    .passthrough();

function credentialsSnapshot(credentials: NasRssWebCredentials): NasRssWebCredentials {
    try {
        const origin = validateNasOrigin(credentials.origin);
        const cookie = credentials.sessionCookie;
        // Credentials are explicitly supplied by the owner, never discovered from a browser.
        if (
            typeof cookie !== "string" ||
            !cookie.trim() ||
            cookie.length > 8192 ||
            /[^\x20-\x7e]/.test(cookie)
        )
            throw new Error();
        return { origin, sessionCookie: cookie };
    } catch {
        throw new Error("NAS会话或允许的地址无效");
    }
}

async function postWire(
    credentials: NasRssWebCredentials,
    wire: string,
    maximum: number,
): Promise<string> {
    let response: Response | undefined;
    try {
        const url = `${validateNasOrigin(credentials.origin)}/do`;
        response = await fetch(url, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Cache-Control": "no-store",
                Cookie: credentials.sessionCookie,
            },
            body: wire,
            credentials: "omit",
            redirect: "error",
            signal: AbortSignal.timeout(10_000),
        });
        if (
            response.status !== 200 ||
            response.redirected ||
            response.url !== url ||
            !response.body
        )
            throw new Error();
        const length = response.headers.get("content-length");
        if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximum))
            throw new Error();
        const reader = response.body.getReader();
        try {
            const parts: Uint8Array[] = [];
            let size = 0;
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                size += value.byteLength;
                if (size > maximum) throw new Error();
                parts.push(value);
            }
            return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts));
        } finally {
            await reader.cancel().catch(() => {});
        }
    } catch {
        // Never reflect a URL, cookie, private feed, response body or provider exception.
        throw new Error("NAS请求或响应不可确认；不会自动重试");
    } finally {
        if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
    }
}

async function readDetail(credentials: NasRssWebCredentials, taskId: number) {
    const wire = JSON.stringify({ cmd: "get_userrss_task", data: { id: taskId } });
    try {
        const body = JSON.parse(await postWire(credentials, wire, 262_144));
        if (!body || body.code !== 0 || !body.detail || body.detail.id !== taskId)
            throw new Error();
        const snapshot = snapshotNasRssTask(body.detail);
        return { rawTask: body.detail, snapshot };
    } catch {
        throw new Error("NAS单任务详情不可确认");
    }
}

/** Explicit single-task read; returns private configuration to the caller, never a public DTO. */
export async function readNasRssPauseRequest(
    credentials: NasRssWebCredentials,
    taskId: number,
): Promise<NasRssHttpPauseRequest> {
    if (!taskIdSchema.safeParse(taskId).success) throw new Error("NAS任务编号无效");
    const { snapshot } = await readDetail(credentialsSnapshot(credentials), taskId);
    return {
        taskId,
        expectedTask: snapshot.task,
        expectedConfigurationDigest: snapshot.configurationDigest,
    };
}

/** HTTP composition only: callers still supply an authorized scope and a durable journal.
 * No route, scheduler, account login, renewal or authority inferred from connection revision.
 */
export async function coordinateNasRssPause(
    journal: RssPauseJournal,
    credentials: NasRssWebCredentials,
    input: unknown,
    intent: NasRssPauseIntent = {},
): Promise<RssPauseCoordinationResult> {
    let binding: z.infer<typeof inputBindingSchema>;
    let fixedCredentials: NasRssWebCredentials;
    let authorizationWindow: NasRssPauseIntent["authorizationWindow"];
    let authorizationSignal: AbortSignal | undefined;
    try {
        if (intent.allowPauseForThisCall !== true)
            return { status: "not_started", code: "PAUSE_NOT_OPTED_IN" };
        if (intent.acceptGlobalSchedulerRebuild !== true)
            return { status: "not_started", code: "SCHEDULER_REBUILD_NOT_ACCEPTED" };
        binding = inputBindingSchema.parse(input);
        if (Buffer.byteLength(binding.pauseRequestWire, "utf8") > 65_536) throw new Error();
        const request = requestBindingSchema.parse(JSON.parse(binding.pauseRequestWire));
        if (request.taskId !== binding.remoteTaskId) throw new Error();
        fixedCredentials = credentialsSnapshot(credentials);
        authorizationWindow = rssPauseAuthorizationWindowSchema
            .optional()
            .parse(intent.authorizationWindow);
        authorizationSignal = rssPauseAuthorizationSignalSchema
            .optional()
            .parse(intent.authorizationSignal);
    } catch {
        return { status: "not_started", code: "INVALID_INPUT" };
    }
    const taskId = binding.remoteTaskId;
    const pauseWire = JSON.stringify({
        cmd: "check_userrss_task",
        data: { ids: [taskId], flag: "disable" },
    });
    let reads = 0;
    let preReadEnabled = false;
    let writeStarted = false;
    const io: NasRssPauseIo = {
        async list() {
            if (reads >= 2 || (reads === 1 && !writeStarted)) throw new Error("NAS读取顺序无效");
            reads++;
            const { rawTask, snapshot } = await readDetail(fixedCredentials, taskId);
            if (reads === 1) preReadEnabled = snapshot.task.enabled;
            // Adapt the fixed detail to the existing orchestrator's list-shaped protocol.
            // No global list call or parser catalog lookup is performed or claimed.
            return { code: 0, data: { tasks: [rawTask], parsers: [] } };
        },
        async postJson(path, wire) {
            if (
                path !== "/do" ||
                wire !== pauseWire ||
                reads !== 1 ||
                !preReadEnabled ||
                writeStarted
            )
                throw new Error("NAS停用请求不在本次范围内");
            writeStarted = true;
            const reply = await postWire(fixedCredentials, wire, 4096);
            // Check raw wire before JSON.parse: duplicate/extra fields must not turn into an ACK.
            if (
                !/^\s*\{\s*(?:"code"\s*:\s*0\s*,\s*"msg"\s*:\s*""|"msg"\s*:\s*""\s*,\s*"code"\s*:\s*0)\s*\}\s*$/.test(
                    reply,
                )
            )
                return null;
            try {
                // RegExp whitespace is broader than JSON whitespace; require valid JSON as well.
                JSON.parse(reply);
            } catch {
                return null;
            }
            return { code: 0, msg: "" };
        },
    };
    return coordinateRssPause(journal, io, binding, {
        allowPauseForThisCall: true,
        acceptGlobalSchedulerRebuild: true,
        authorizationWindow,
        authorizationSignal,
    });
}
