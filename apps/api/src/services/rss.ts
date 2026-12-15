import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull, or } from "drizzle-orm";
import {
    getDb,
    rssTemplates,
    rssDrafts,
    rssConnections,
    rssExtensionKeys,
} from "@trakt-dashboard/db";
import type {
    RssTemplate,
    RssDraft,
    RssBinding,
    RssPreview,
    RssPushInput,
    RssConnection,
    RssConnectionInput,
    RssExtensionKey,
    RssSource,
} from "@trakt-dashboard/types";
import { z } from "zod";
import { decryptToken, encryptToken } from "../lib/encrypt.js";
import { resolveApiSecret } from "../lib/secret.js";
import { previewRssTitles, rssBindingSchema, rssTemplateConfigSchema } from "./rss-filter.js";
import { fetchRssTitles, redactFeedUrl, validateFeedUrl, validateNasOrigin } from "./rss-http.js";
import { NasRssClient, findExactCreatedTask, type NasRssCredentials } from "./rss-nas.js";

export class RssError extends Error {
    constructor(
        public status: number,
        message: string,
    ) {
        super(message);
    }
}
const sourceSchema = z.enum(["mikan", "kisssub"]);
export const rssTemplateSchema = z
    .object({
        name: z.string().trim().min(1).max(80),
        source: sourceSchema,
        config: rssTemplateConfigSchema,
    })
    .strict();
export const rssPushSchema = z
    .object({
        requestId: z.string().uuid(),
        feedUrl: z.string().min(1).max(4096),
        templateId: z.number().int().positive(),
        binding: rssBindingSchema,
        mode: z.enum(["draft", "create-disabled"]).default("draft"),
    })
    .strict();
const secretInput = z
    .string()
    .min(1)
    .max(4096)
    .refine((v) => !/[\r\n]/.test(v), "凭据不可包含换行")
    .nullable()
    .optional();
export const rssConnectionSchema = z
    .object({
        origin: z.string().max(512),
        readToken: secretInput,
        sessionCookie: secretInput,
        allowCreateDisabled: z.boolean().default(false),
        expectedRevision: z.number().int().min(0).max(2_147_483_646),
    })
    .strict();
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const encrypt = (value: string) => encryptToken(value, resolveApiSecret());
const decrypt = (value: string) => decryptToken(value, resolveApiSecret());
const sourceOf = (url: string): RssSource | null => {
    const hostname = new URL(url).hostname.toLowerCase();
    if (["mikanani.me", "www.mikanani.me", "mikanime.tv", "www.mikanime.tv"].includes(hostname))
        return "mikan";
    if (["kisssub.org", "www.kisssub.org"].includes(hostname)) return "kisssub";
    return null;
};

type TemplateRow = typeof rssTemplates.$inferSelect;
type DraftRow = typeof rssDrafts.$inferSelect;
type KeyRow = typeof rssExtensionKeys.$inferSelect;
function templateDto(row: TemplateRow): RssTemplate {
    return {
        id: row.id,
        name: row.name,
        source: sourceSchema.parse(row.source),
        config: rssTemplateConfigSchema.parse(row.config),
        createdAt: row.createdAt.toISOString(),
    };
}
const previewSchema = z.object({
    include: z.string(),
    exclude: z.string(),
    allowed: z.number().int().nonnegative(),
    rejected: z.number().int().nonnegative(),
    uncertain: z.number().int().nonnegative(),
    entries: z
        .array(
            z.object({
                title: z.string(),
                decision: z.enum(["allow", "reject", "uncertain"]),
                reason: z.string(),
            }),
        )
        .max(100),
});
function draftDto(row: DraftRow): RssDraft {
    const snapshot = rssTemplateSchema.parse(row.templateSnapshot);
    return {
        id: row.id,
        templateId: row.templateId,
        source: snapshot.source,
        feedUrl: redactFeedUrl(decrypt(row.feedUrlCipher)),
        binding: rssBindingSchema.parse(row.binding),
        status: z
            .enum(["draft", "ready", "submitting", "created-disabled", "uncertain", "failed"])
            .parse(row.status),
        preview: row.preview ? previewSchema.parse(row.preview) : null,
        remoteTaskId: row.remoteTaskId,
        error: row.error,
        createdAt: row.createdAt.toISOString(),
    };
}
function keyDto(row: KeyRow): RssExtensionKey {
    return {
        id: row.id,
        label: row.label,
        prefix: row.prefix,
        expiresAt: row.expiresAt.toISOString(),
        revokedAt: row.revokedAt?.toISOString() ?? null,
    };
}

export async function listRssTemplates(userId: number): Promise<RssTemplate[]> {
    return (await getDb().select().from(rssTemplates).where(eq(rssTemplates.userId, userId))).map(
        templateDto,
    );
}
export async function createRssTemplate(userId: number, input: unknown): Promise<RssTemplate> {
    const parsed = rssTemplateSchema.parse(input);
    if (
        parsed.config.savePath &&
        (!parsed.config.savePath.startsWith("/") ||
            parsed.config.savePath.split("/").includes(".."))
    )
        throw new RssError(400, "下载目录必须是无上级遍历的绝对路径");
    const [row] = await getDb()
        .insert(rssTemplates)
        .values({ userId, ...parsed })
        .returning();
    return templateDto(row);
}
async function draftRow(userId: number, id: number): Promise<DraftRow> {
    const [row] = await getDb()
        .select()
        .from(rssDrafts)
        .where(and(eq(rssDrafts.userId, userId), eq(rssDrafts.id, id)));
    if (!row) throw new RssError(404, "RSS草稿不存在");
    return row;
}
export async function listRssDrafts(userId: number): Promise<RssDraft[]> {
    return (await getDb().select().from(rssDrafts).where(eq(rssDrafts.userId, userId))).map(
        draftDto,
    );
}
export async function getRssDraft(userId: number, id: number): Promise<RssDraft> {
    return draftDto(await draftRow(userId, id));
}

export async function createRssDraft(userId: number, input: RssPushInput): Promise<RssDraft> {
    const parsed = rssPushSchema.parse(input);
    const [template] = await getDb()
        .select()
        .from(rssTemplates)
        .where(and(eq(rssTemplates.id, parsed.templateId), eq(rssTemplates.userId, userId)));
    if (!template) throw new RssError(404, "RSS模板不存在");
    const snapshot = rssTemplateSchema.parse({
        name: template.name,
        source: template.source,
        config: template.config,
    });
    const feedUrl = validateFeedUrl(parsed.feedUrl, snapshot.source).toString();
    const binding: RssBinding = {
        ...parsed.binding,
        aliases: [...new Set(parsed.binding.aliases)].sort(),
    };
    const payloadHash = digest(
        JSON.stringify({ feedUrl, templateId: template.id, snapshot, binding }),
    );
    const [previousRequest] = await getDb()
        .select()
        .from(rssDrafts)
        .where(and(eq(rssDrafts.userId, userId), eq(rssDrafts.requestId, parsed.requestId)));
    if (previousRequest) {
        if (previousRequest.payloadHash !== payloadHash)
            throw new RssError(409, "同requestId不能更换订阅内容");
        return draftDto(previousRequest);
    }
    const [row] = await getDb()
        .insert(rssDrafts)
        .values({
            userId,
            templateId: template.id,
            requestId: parsed.requestId,
            payloadHash,
            feedUrlCipher: encrypt(feedUrl),
            binding,
            templateSnapshot: snapshot,
        })
        .onConflictDoNothing()
        .returning();
    if (row) return draftDto(row);
    const [existing] = await getDb()
        .select()
        .from(rssDrafts)
        .where(
            and(
                eq(rssDrafts.userId, userId),
                or(
                    eq(rssDrafts.requestId, parsed.requestId),
                    eq(rssDrafts.payloadHash, payloadHash),
                ),
            ),
        );
    if (!existing || existing.payloadHash !== payloadHash)
        throw new RssError(409, "并发草稿身份冲突");
    return draftDto(existing);
}

export async function previewRssDraft(
    userId: number,
    id: number,
    titles?: string[],
): Promise<RssDraft> {
    const row = await draftRow(userId, id);
    if (!["draft", "ready", "failed"].includes(row.status)) return draftDto(row);
    const snapshot = rssTemplateSchema.parse(row.templateSnapshot);
    const binding = rssBindingSchema.parse(row.binding);
    let preview: RssPreview;
    try {
        preview = previewRssTitles(
            titles ?? (await fetchRssTitles(decrypt(row.feedUrlCipher), snapshot.source)),
            binding,
            snapshot.config,
        );
    } catch {
        throw new RssError(502, "RSS预览失败，来源/格式或网络需核实；未执行NAS动作");
    }
    const [updated] = await getDb()
        .update(rssDrafts)
        .set({
            preview,
            status: preview.allowed > 0 && preview.uncertain === 0 ? "ready" : "draft",
            error: null,
            updatedAt: new Date(),
        })
        .where(
            and(
                eq(rssDrafts.userId, userId),
                eq(rssDrafts.id, id),
                or(
                    eq(rssDrafts.status, "draft"),
                    eq(rssDrafts.status, "ready"),
                    eq(rssDrafts.status, "failed"),
                ),
            ),
        )
        .returning();
    return draftDto(updated ?? (await draftRow(userId, id)));
}

function connectionDto(row?: typeof rssConnections.$inferSelect): RssConnection {
    if (
        row &&
        (!Number.isInteger(row.revision) || row.revision < 0 || row.revision > 2_147_483_647)
    )
        throw new RssError(502, "本地连接配置版本无效");
    return {
        origin: row?.origin ?? null,
        hasReadToken: !!row?.readTokenCipher,
        hasSessionCookie: !!row?.sessionCookieCipher,
        allowCreateDisabled: row?.allowCreateDisabled ?? false,
        revision: row?.revision ?? 0,
    };
}
export async function getRssConnection(userId: number): Promise<RssConnection> {
    const [row] = await getDb()
        .select()
        .from(rssConnections)
        .where(eq(rssConnections.userId, userId));
    return connectionDto(row);
}
export async function saveRssConnection(
    userId: number,
    input: RssConnectionInput,
): Promise<RssConnection> {
    const parsed = rssConnectionSchema.parse(input);
    const origin = validateNasOrigin(parsed.origin);
    const db = getDb();
    const [previous] = await db
        .select()
        .from(rssConnections)
        .where(eq(rssConnections.userId, userId));
    const conflict = () => new RssError(409, "连接配置已变化，请重新载入后决定；未覆盖当前配置");
    if (connectionDto(previous).revision !== parsed.expectedRevision) throw conflict();
    const resolve = (incoming: string | null | undefined, old: string | null) =>
        incoming === undefined ? old : incoming === null ? null : encrypt(incoming);
    // A changed service origin must not silently inherit credentials for another host.
    const sameOrigin = previous?.origin === origin;
    const values = {
        userId,
        origin,
        readTokenCipher: resolve(
            parsed.readToken,
            sameOrigin ? (previous?.readTokenCipher ?? null) : null,
        ),
        sessionCookieCipher: resolve(
            parsed.sessionCookie,
            sameOrigin ? (previous?.sessionCookieCipher ?? null) : null,
        ),
        allowCreateDisabled: parsed.allowCreateDisabled,
        revision: parsed.expectedRevision + 1,
        updatedAt: new Date(),
    };
    // The read above is only an editing baseline. The write must still win its CAS.
    // This local revision is not a remote NAS identity or an execution generation.
    const [saved] = previous
        ? await db
              .update(rssConnections)
              .set(values)
              .where(
                  and(
                      eq(rssConnections.userId, userId),
                      eq(rssConnections.revision, parsed.expectedRevision),
                  ),
              )
              .returning()
        : await db
              .insert(rssConnections)
              .values(values)
              .onConflictDoNothing({ target: rssConnections.userId })
              .returning();
    if (!saved) throw conflict();
    return connectionDto(saved);
}
async function nasCredentials(userId: number): Promise<{
    client: NasRssClient;
    allowed: boolean;
    hasSessionCookie: boolean;
}> {
    const [row] = await getDb()
        .select()
        .from(rssConnections)
        .where(eq(rssConnections.userId, userId));
    if (!row) throw new RssError(409, "尚未配置NAS连接");
    const credentials: NasRssCredentials = {
        origin: validateNasOrigin(row.origin),
        readToken: row.readTokenCipher ? decrypt(row.readTokenCipher) : null,
        sessionCookie: row.sessionCookieCipher ? decrypt(row.sessionCookieCipher) : null,
    };
    return {
        client: new NasRssClient(credentials),
        allowed: row.allowCreateDisabled,
        hasSessionCookie: !!credentials.sessionCookie,
    };
}
export async function testRssConnection(userId: number) {
    const { client } = await nasCredentials(userId);
    const listing = await client.list();
    return { ok: true, parsers: listing.parsers, tasksCount: listing.tasks.length };
}

export async function importRssTemplates(userId: number): Promise<RssTemplate[]> {
    const { client } = await nasCredentials(userId);
    const { tasks, parsers } = await client.list();
    const selected = tasks
        .filter(
            (t) =>
                t.configurationVerified &&
                (t.filterMode === "default" || t.filterMode === "group") &&
                t.uses === "D" &&
                !t.include &&
                !t.exclude &&
                t.addresses.length === 1 &&
                parsers.some((p) => p.id === t.parsers[0]) &&
                sourceOf(t.addresses[0]),
        )
        .slice(0, 3);
    if (!selected.length)
        throw new RssError(
            409,
            "未找到可安全提取的单feed样本；含旧正则或多feed任务须先脱敏/人工确认，不会忽略旧过滤",
        );
    const result: RssTemplate[] = [];
    for (const task of selected) {
        result.push(
            await createRssTemplate(userId, {
                name: `导入默认 · ${task.name}`.slice(0, 80),
                source: sourceOf(task.addresses[0]),
                config: {
                    parserId: task.parsers[0],
                    filterGroupId: task.filterGroupId,
                    downloadSettingId: task.downloadSettingId,
                    interval: task.interval,
                    proxy: task.proxy,
                    savePath: task.savePath,
                    fansubKeywords: [],
                    languageKeywords: [],
                    qualityKeywords: [],
                    excludeKeywords: [],
                    excludeBatch: true,
                },
            }),
        );
    }
    return result;
}

function nativeName(row: DraftRow, binding: RssBinding): string {
    return `Dash#${row.id} · ${binding.title} S${String(binding.season).padStart(2, "0")}`;
}
export async function submitRssDraft(userId: number, id: number): Promise<RssDraft> {
    const original = await draftRow(userId, id);
    if (original.status === "created-disabled") return draftDto(original);
    const { client, allowed, hasSessionCookie } = await nasCredentials(userId);
    if (!allowed) throw new RssError(403, "NAS禁用任务创建开关未开启；仅保留草稿");
    const snapshot = rssTemplateSchema.parse(original.templateSnapshot);
    const binding = rssBindingSchema.parse(original.binding);
    const preview = original.preview ? previewSchema.parse(original.preview) : null;
    if (!preview || preview.allowed < 1 || preview.uncertain > 0)
        throw new RssError(409, "需先通过作品季预览，不确定项不能自动提交");
    const feedUrl = validateFeedUrl(decrypt(original.feedUrlCipher), snapshot.source).toString();
    const name = nativeName(original, binding);
    const filter = { include: preview.include, exclude: preview.exclude };
    const before = await client.list();
    const known = findExactCreatedTask(before.tasks, name, feedUrl, snapshot.config, filter);
    if (known) {
        const [row] = await getDb()
            .update(rssDrafts)
            .set({
                status: "created-disabled",
                remoteTaskId: known.id,
                error: null,
                updatedAt: new Date(),
            })
            .where(and(eq(rssDrafts.id, id), eq(rssDrafts.userId, userId)))
            .returning();
        return draftDto(row);
    }
    if (["submitting", "uncertain"].includes(original.status))
        throw new RssError(409, "创建结果尚不确定且没有唯一读回；不重新发送，请人工核对NAS");
    if (original.status !== "ready") throw new RssError(409, "RSS草稿未就绪");
    if (!hasSessionCookie)
        throw new RssError(409, "未配置NAS创建所需Web会话；保留就绪草稿，未发送创建");
    if (Date.now() - original.updatedAt.getTime() > 15 * 60 * 1000)
        throw new RssError(409, "预览已过期，请重新预览");
    if (!before.parsers.some((p) => p.id === snapshot.config.parserId))
        throw new RssError(409, "NAS解析器不存在，不能猜ID创建");
    if (
        before.tasks.some(
            (t) =>
                t.addresses.includes(feedUrl) &&
                t.include === filter.include &&
                t.exclude === filter.exclude,
        )
    )
        throw new RssError(409, "NAS已有同源同规则任务，不重复新建或按名称认领");
    const [claimed] = await getDb()
        .update(rssDrafts)
        .set({ status: "submitting", error: null, updatedAt: new Date() })
        .where(
            and(eq(rssDrafts.id, id), eq(rssDrafts.userId, userId), eq(rssDrafts.status, "ready")),
        )
        .returning();
    if (!claimed) return getRssDraft(userId, id);
    try {
        await client.createDisabled(name, feedUrl, snapshot.config, filter);
        const after = await client.list();
        const created = findExactCreatedTask(after.tasks, name, feedUrl, snapshot.config, filter);
        if (!created || before.tasks.some((t) => t.id === created.id))
            throw new Error("新对象身份无法确认");
        const [row] = await getDb()
            .update(rssDrafts)
            .set({
                status: "created-disabled",
                remoteTaskId: created.id,
                error: null,
                updatedAt: new Date(),
            })
            .where(and(eq(rssDrafts.id, id), eq(rssDrafts.userId, userId)))
            .returning();
        return draftDto(row);
    } catch {
        const [row] = await getDb()
            .update(rssDrafts)
            .set({
                status: "uncertain",
                error: "NAS创建/读回未完成，可能已创建；只读核对前禁止再次发送",
                updatedAt: new Date(),
            })
            .where(and(eq(rssDrafts.id, id), eq(rssDrafts.userId, userId)))
            .returning();
        return draftDto(row);
    }
}

export async function listRssExtensionKeys(userId: number): Promise<RssExtensionKey[]> {
    return (
        await getDb().select().from(rssExtensionKeys).where(eq(rssExtensionKeys.userId, userId))
    ).map(keyDto);
}
export async function createRssExtensionKey(userId: number, label: string) {
    const name = z.string().trim().min(1).max(80).parse(label);
    const token = `rssx_${randomBytes(32).toString("base64url")}`;
    const [row] = await getDb()
        .insert(rssExtensionKeys)
        .values({
            userId,
            label: name,
            tokenHash: digest(token),
            prefix: token.slice(0, 12),
            expiresAt: new Date(Date.now() + 30 * 86400_000),
        })
        .returning();
    return { token, key: keyDto(row) };
}
export async function revokeRssExtensionKey(userId: number, id: number): Promise<void> {
    await getDb()
        .update(rssExtensionKeys)
        .set({ revokedAt: new Date() })
        .where(and(eq(rssExtensionKeys.userId, userId), eq(rssExtensionKeys.id, id)));
}
export async function verifyRssExtensionKey(token: string): Promise<number | null> {
    if (!/^rssx_[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const [row] = await getDb()
        .select()
        .from(rssExtensionKeys)
        .where(
            and(
                eq(rssExtensionKeys.tokenHash, digest(token)),
                isNull(rssExtensionKeys.revokedAt),
                gt(rssExtensionKeys.expiresAt, new Date()),
            ),
        );
    if (!row) return null;
    await getDb()
        .update(rssExtensionKeys)
        .set({ lastUsedAt: new Date() })
        .where(eq(rssExtensionKeys.id, row.id));
    return row.userId;
}
