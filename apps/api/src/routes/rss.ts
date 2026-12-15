import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { z } from "zod";
import {
    RssError,
    createRssDraft,
    createRssExtensionKey,
    createRssTemplate,
    getRssConnection,
    getRssDraft,
    importRssTemplates,
    listRssDrafts,
    listRssExtensionKeys,
    listRssTemplates,
    previewRssDraft,
    revokeRssExtensionKey,
    rssConnectionSchema,
    rssPushSchema,
    saveRssConnection,
    submitRssDraft,
    testRssConnection,
    verifyRssExtensionKey,
} from "../services/rss.js";
import { previewRssLifecycle } from "../services/rss-lifecycle.js";
import { rssManualPauseRoutes } from "./rss-manual-pause.js";
import { listRssPauseActions, rssPauseHistoryQuerySchema } from "../services/rss-pause-history.js";
import {
    getRssLifecycleManagement,
    saveRssLifecyclePolicy,
    recordRssLifecycleCheck,
} from "../services/rss-lifecycle-planner.js";

type Env = { Variables: { userId: number } };
type Handler = (c: Context<Env>) => Promise<unknown>;
function handler(action: Handler) {
    return async (c: Context<Env>) => {
        try {
            return c.json({ data: await action(c) });
        } catch (error) {
            if (error instanceof z.ZodError)
                return c.json({ error: error.issues[0]?.message ?? "参数不合法" }, 400);
            if (error instanceof RssError)
                return c.json(
                    { error: error.message },
                    error.status as 400 | 403 | 404 | 409 | 502,
                );
            return c.json({ error: "RSS接口失败，连接/格式或权限需核实；未假报成功" }, 502);
        }
    };
}
const id = (c: Context<Env>) => z.coerce.number().int().positive().parse(c.req.param("id"));
const managedId = (c: Context<Env>) =>
    z.coerce.number().int().positive().max(2_147_483_647).parse(c.req.param("id"));

export const rssRoutes = new Hono<Env>();
rssRoutes.use("*", bodyLimit({ maxSize: 32_768 }));
rssRoutes.route("/manual-pause", rssManualPauseRoutes);
rssRoutes.get(
    "/pause-actions",
    handler((c) => {
        c.header("Cache-Control", "private, no-store");
        const query = Object.fromEntries(
            Object.entries(c.req.queries()).map(([key, values]) => [
                key,
                values.length === 1 ? values[0] : values,
            ]),
        );
        return listRssPauseActions(c.get("userId"), rssPauseHistoryQuerySchema.parse(query));
    }),
);
rssRoutes.get(
    "/templates",
    handler((c) => listRssTemplates(c.get("userId"))),
);
rssRoutes.post(
    "/templates",
    handler(async (c) => createRssTemplate(c.get("userId"), await c.req.json())),
);
rssRoutes.post(
    "/templates/import-nas",
    handler((c) => importRssTemplates(c.get("userId"))),
);
rssRoutes.get(
    "/drafts",
    handler((c) => listRssDrafts(c.get("userId"))),
);
rssRoutes.get(
    "/drafts/:id",
    handler((c) => getRssDraft(c.get("userId"), id(c))),
);
rssRoutes.get(
    "/drafts/:id/lifecycle-preview",
    handler((c) => {
        c.header("Cache-Control", "private, no-store");
        const draftId = z.coerce
            .number()
            .int()
            .positive()
            .max(2_147_483_647)
            .parse(c.req.param("id"));
        return previewRssLifecycle(c.get("userId"), draftId);
    }),
);
rssRoutes.get(
    "/drafts/:id/lifecycle-management",
    handler((c) => {
        c.header("Cache-Control", "private, no-store");
        return getRssLifecycleManagement(c.get("userId"), managedId(c));
    }),
);
rssRoutes.put(
    "/drafts/:id/lifecycle-policy",
    handler(async (c) => {
        c.header("Cache-Control", "private, no-store");
        const draftId = managedId(c);
        return saveRssLifecyclePolicy(c.get("userId"), draftId, await c.req.json());
    }),
);
rssRoutes.post(
    "/drafts/:id/lifecycle-check",
    handler(async (c) => {
        c.header("Cache-Control", "private, no-store");
        const draftId = managedId(c);
        const text = await c.req.text();
        if (text) {
            let input: unknown;
            try {
                input = JSON.parse(text);
            } catch {
                throw new RssError(400, "巡检参数不是合法JSON");
            }
            z.object({}).strict().parse(input);
        }
        return recordRssLifecycleCheck(c.get("userId"), draftId);
    }),
);
rssRoutes.post(
    "/drafts",
    handler(async (c) =>
        createRssDraft(c.get("userId"), {
            ...rssPushSchema.parse(await c.req.json()),
            mode: "draft",
        }),
    ),
);
rssRoutes.post(
    "/drafts/:id/preview",
    handler((c) => previewRssDraft(c.get("userId"), id(c))),
);
rssRoutes.post(
    "/drafts/:id/submit",
    handler((c) => submitRssDraft(c.get("userId"), id(c))),
);
rssRoutes.get(
    "/connection",
    handler((c) => {
        c.header("Cache-Control", "private, no-store");
        return getRssConnection(c.get("userId"));
    }),
);
rssRoutes.put(
    "/connection",
    handler(async (c) => {
        c.header("Cache-Control", "private, no-store");
        return saveRssConnection(c.get("userId"), rssConnectionSchema.parse(await c.req.json()));
    }),
);
rssRoutes.post(
    "/connection/test",
    handler((c) => testRssConnection(c.get("userId"))),
);
rssRoutes.get(
    "/extension-keys",
    handler((c) => listRssExtensionKeys(c.get("userId"))),
);
rssRoutes.post(
    "/extension-keys",
    handler(async (c) => {
        const body = z
            .object({ label: z.string().trim().min(1).max(80) })
            .strict()
            .parse(await c.req.json());
        return createRssExtensionKey(c.get("userId"), body.label);
    }),
);
rssRoutes.post(
    "/extension-keys/:id/revoke",
    handler(async (c) => {
        await revokeRssExtensionKey(c.get("userId"), id(c));
        return { ok: true };
    }),
);

// Opaque rssx_ tokens are NOT accepted by the ordinary JWT API. This isolated
// surface has only template summaries and draft/disabled creation, never settings/delete.
export const rssExtensionRoutes = new Hono<Env>();
rssExtensionRoutes.use(
    "*",
    cors({
        origin: (origin) =>
            /^chrome-extension:\/\/[a-p]{32}$/.test(origin) ||
            /^moz-extension:\/\/[0-9a-f-]+$/.test(origin)
                ? origin
                : "",
        allowMethods: ["GET", "POST", "OPTIONS"],
        allowHeaders: ["Authorization", "Content-Type"],
        credentials: false,
    }),
);
rssExtensionRoutes.use("*", bodyLimit({ maxSize: 32_768 }));
rssExtensionRoutes.use("*", async (c, next) => {
    const header = c.req.header("Authorization") ?? "";
    const userId = header.startsWith("Bearer ")
        ? await verifyRssExtensionKey(header.slice(7))
        : null;
    if (!userId) return c.json({ error: "插件凭据无效/已撤销或过期" }, 401);
    c.set("userId", userId);
    await next();
});
rssExtensionRoutes.get(
    "/templates",
    handler(async (c) =>
        (await listRssTemplates(c.get("userId"))).map(({ id, name, source }) => ({
            id,
            name,
            source,
        })),
    ),
);
rssExtensionRoutes.post(
    "/push",
    handler(async (c) => {
        const input = rssPushSchema.parse(await c.req.json());
        let draft = await createRssDraft(c.get("userId"), input);
        if (input.mode === "create-disabled" && draft.status !== "created-disabled") {
            if (["draft", "ready", "failed"].includes(draft.status))
                draft = await previewRssDraft(c.get("userId"), draft.id);
            draft = await submitRssDraft(c.get("userId"), draft.id);
        }
        return {
            draftId: draft.id,
            status: draft.status,
            remoteTaskId: draft.remoteTaskId,
            error: draft.error,
        };
    }),
);
