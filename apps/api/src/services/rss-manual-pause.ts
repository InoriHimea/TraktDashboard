import { createHash, createHmac, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import { getDb, rssConnections } from "@trakt-dashboard/db";
import type {
    RssManualPauseAvailability,
    RssManualPausePreview,
    RssManualPauseResult,
} from "@trakt-dashboard/types";
import { z } from "zod";
import { decryptToken, encryptToken } from "../lib/encrypt.js";
import { validateNasOrigin } from "./rss-http.js";
import { coordinateNasRssPause, readNasRssPauseRequest } from "./rss-nas-pause-transport.js";
import { createRssPauseJournal } from "./rss-pause-journal.js";
import type { RssPauseJournal } from "./rss-pause-record.js";
import { RssError } from "./rss.js";

const positiveId = z.number().int().min(1).max(2_147_483_647);
const revision = z.number().int().min(0).max(2_147_483_647);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const lifetimeMs = 120_000;
const encrypted = z
    .string()
    .max(24_000)
    .regex(/^v1:[a-f0-9]{24}:(?:[a-f0-9]{2})+:[a-f0-9]{32}$/);
const previewInputSchema = z
    .object({ taskId: positiveId, expectedConnectionRevision: revision })
    .strict();
const confirmInputSchema = z
    .object({
        confirmation: encrypted,
        confirmWholeTask: z.literal(true),
        acceptGlobalSchedulerRebuild: z.literal(true),
    })
    .strict();
const confirmationSchema = z
    .object({
        purpose: z.literal("rss-manual-pause-v1"),
        userId: positiveId,
        taskId: positiveId,
        connectionRevision: revision,
        connectionFingerprint: digest,
        operationKey: digest,
        issuedAt: z.number().int().positive().safe(),
        expiresAt: z.number().int().positive().safe(),
        pauseRequestWire: z.string().min(1).max(65_536),
    })
    .strict();
const connectionSchema = z
    .object({
        userId: positiveId,
        origin: z.string().max(2048),
        revision,
        sessionCookieCipher: encrypted,
    })
    .strict();
type Connection = z.infer<typeof connectionSchema>;
type Confirmation = z.infer<typeof confirmationSchema>;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function configuredSecret(): string | null {
    const secret = process.env.API_SECRET;
    return secret && secret.length >= 32 ? secret : null;
}
export function getRssManualPauseAvailability(): RssManualPauseAvailability {
    return {
        enabled: process.env.RSS_MANUAL_PAUSE_ENABLED === "true" && configuredSecret() !== null,
        scope: "whole-task",
        automatic: false,
    };
}
function requireConfiguration(): string {
    if (process.env.RSS_MANUAL_PAUSE_ENABLED !== "true")
        throw new RssError(403, "人工暂停入口未开启；不会执行NAS操作");
    const secret = configuredSecret();
    if (!secret) throw new RssError(503, "人工暂停需要显式配置服务端密钥；不使用开发回退密钥");
    return secret;
}
function confirmationKey(secret: string): string {
    return createHmac("sha256", secret).update("rss-manual-pause-confirmation-v1").digest("hex");
}
function fingerprint(connection: Connection): string {
    return hash(
        JSON.stringify([
            connection.userId,
            connection.origin,
            connection.revision,
            connection.sessionCookieCipher,
        ]),
    );
}
function assertFresh(confirmation: Confirmation) {
    const now = Date.now();
    if (
        confirmation.expiresAt !== confirmation.issuedAt + lifetimeMs ||
        now < confirmation.issuedAt ||
        now >= confirmation.expiresAt
    )
        throw new RssError(409, "暂停确认已过期或时钟变化；请先核对历史，勿自动重试");
}
function openConfirmation(value: string, secret: string, userId: number): Confirmation {
    let confirmation: Confirmation;
    try {
        // decryptToken accepts legacy plaintext elsewhere; the strict envelope is mandatory here.
        confirmation = confirmationSchema.parse(
            JSON.parse(decryptToken(value, confirmationKey(secret))),
        );
    } catch {
        throw new RssError(400, "暂停确认无效；未执行NAS操作");
    }
    if (confirmation.userId !== userId)
        throw new RssError(403, "暂停确认不属于当前用户；未执行NAS操作");
    assertFresh(confirmation);
    return confirmation;
}

async function withConnection<T>(
    userId: number,
    expectedRevision: number,
    action: (connection: Connection, authorizationSignal: AbortSignal) => Promise<T>,
): Promise<T> {
    const lifetime = new AbortController();
    try {
        return await getDb().transaction(async (tx) => {
            const [raw] = await tx
                .select({
                    userId: rssConnections.userId,
                    origin: rssConnections.origin,
                    revision: rssConnections.revision,
                    sessionCookieCipher: rssConnections.sessionCookieCipher,
                })
                .from(rssConnections)
                .where(eq(rssConnections.userId, userId))
                .for("share", { noWait: true });
            if (!raw) throw new RssError(409, "尚未配置当前用户的NAS连接");
            const parsed = connectionSchema.safeParse(raw);
            if (!parsed.success)
                throw new RssError(409, "NAS连接或加密Web会话无效，请通过连接设置重新配置");
            const connection = parsed.data;
            if (connection.userId !== userId || connection.revision !== expectedRevision)
                throw new RssError(409, "连接配置已变化，请重新载入并预览；未执行NAS操作");
            if (validateNasOrigin(connection.origin) !== connection.origin)
                throw new Error("INVALID_ORIGIN");
            // A healthy transaction holds this row through read/write/readback. Once its failure
            // is observed, revoke unissued writes even if an asynchronous callback is still running.
            return action(connection, lifetime.signal);
        });
    } finally {
        lifetime.abort();
    }
}

let journal: RssPauseJournal | undefined;
function durableJournal(): RssPauseJournal {
    if (!journal) {
        const url = process.env.DATABASE_URL;
        if (!url) throw new Error("RSS_PAUSE_DATABASE_UNAVAILABLE");
        // Separate root pool: connection-row locks use getDb's pool. Sharing that pool could
        // exhaust it with lock holders waiting for their durable claim's second connection.
        journal = createRssPauseJournal(postgres(url, { max: 2, connect_timeout: 5 }));
    }
    return journal;
}

export async function previewRssManualPause(
    userId: number,
    input: unknown,
): Promise<RssManualPausePreview> {
    const secret = requireConfiguration();
    const parsed = previewInputSchema.safeParse(input);
    if (!positiveId.safeParse(userId).success || !parsed.success)
        throw new RssError(400, "人工暂停预览参数无效");
    const { taskId, expectedConnectionRevision } = parsed.data;
    try {
        return await withConnection(userId, expectedConnectionRevision, async (connection) => {
            const request = await readNasRssPauseRequest(
                {
                    origin: connection.origin,
                    sessionCookie: decryptToken(connection.sessionCookieCipher, secret),
                },
                taskId,
            );
            const issuedAt = Date.now();
            const dto: RssManualPausePreview = {
                taskId,
                enabled: request.expectedTask.enabled,
                connectionRevision: connection.revision,
                observedAt: new Date(issuedAt).toISOString(),
                expiresAt: null,
                confirmation: null,
                scope: "whole-task",
                automatic: false,
            };
            if (!dto.enabled) return dto;
            const confirmation: Confirmation = {
                purpose: "rss-manual-pause-v1",
                userId,
                taskId,
                connectionRevision: connection.revision,
                connectionFingerprint: fingerprint(connection),
                operationKey: randomBytes(32).toString("hex"),
                issuedAt,
                expiresAt: issuedAt + lifetimeMs,
                pauseRequestWire: JSON.stringify(request),
            };
            const sealed = encryptToken(JSON.stringify(confirmation), confirmationKey(secret));
            if (!encrypted.safeParse(sealed).success)
                throw new RssError(409, "任务配置超过人工确认大小上限；未生成可执行确认");
            return {
                ...dto,
                confirmation: sealed,
                expiresAt: new Date(confirmation.expiresAt).toISOString(),
            };
        });
    } catch (error) {
        if (error instanceof RssError) throw error;
        throw new RssError(502, "NAS预览或连接锁定失败；未执行暂停，也不会自动重试");
    }
}

export async function confirmRssManualPause(
    userId: number,
    input: unknown,
): Promise<RssManualPauseResult> {
    const secret = requireConfiguration();
    const parsed = confirmInputSchema.safeParse(input);
    if (!positiveId.safeParse(userId).success || !parsed.success)
        throw new RssError(400, "须提交有效确认并明确接受整任务停用及全局调度重建");
    const confirmation = openConfirmation(parsed.data.confirmation, secret, userId);
    let entered = false;
    let outcome: RssManualPauseResult | undefined;
    try {
        return await withConnection(
            userId,
            confirmation.connectionRevision,
            async (connection, authorizationSignal) => {
                if (fingerprint(connection) !== confirmation.connectionFingerprint)
                    throw new RssError(409, "连接凭据配置已变化，请重新预览；未执行NAS操作");
                assertFresh(confirmation);
                const credentials = {
                    origin: connection.origin,
                    sessionCookie: decryptToken(connection.sessionCookieCipher, secret),
                };
                const store = durableJournal();
                entered = true;
                outcome = await coordinateNasRssPause(
                    store,
                    credentials,
                    {
                        userId,
                        operationKey: confirmation.operationKey,
                        // A stable application safety partition, NOT a verified remote instance identity.
                        // Revision/credential edits cannot rotate away an uncertain target's hold.
                        connectionNamespace: hash(
                            JSON.stringify(["manual-web-origin-v1", connection.origin]),
                        ),
                        connectionGeneration: 1,
                        remoteTaskId: confirmation.taskId,
                        pauseRequestWire: confirmation.pauseRequestWire,
                    },
                    {
                        allowPauseForThisCall: true,
                        acceptGlobalSchedulerRebuild: true,
                        authorizationSignal,
                        authorizationWindow: {
                            notBefore: confirmation.issuedAt,
                            expiresAt: confirmation.expiresAt,
                        },
                    },
                );
                return outcome;
            },
        );
    } catch (error) {
        // The journal commits independently of the read-only connection-row lock transaction.
        if (outcome) return outcome;
        if (entered) return { status: "storage_uncertain", phase: "completion" };
        if (error instanceof RssError) throw error;
        throw new RssError(503, "连接或暂停记录存储不可用；未开始执行，不会自动重试");
    }
}
