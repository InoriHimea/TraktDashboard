import { Hono, type Context } from "hono";
import {
    confirmRssManualPause,
    getRssManualPauseAvailability,
    previewRssManualPause,
} from "../services/rss-manual-pause.js";
import { RssError } from "../services/rss.js";

type Env = { Variables: { userId: number } };
async function body(c: Context<Env>): Promise<unknown> {
    if (c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json")
        throw new RssError(400, "人工暂停仅接受JSON请求");
    if (c.req.header("Sec-Fetch-Site") === "cross-site")
        throw new RssError(403, "人工暂停不接受跨站请求");
    try {
        return await c.req.json();
    } catch {
        throw new RssError(400, "人工暂停参数不是合法JSON");
    }
}
function handler(action: (c: Context<Env>) => Promise<unknown> | unknown) {
    return async (c: Context<Env>) => {
        try {
            return c.json({ data: await action(c) });
        } catch (error) {
            if (error instanceof RssError && [400, 403, 409, 502, 503].includes(error.status))
                return c.json(
                    { error: error.message },
                    error.status as 400 | 403 | 409 | 502 | 503,
                );
            return c.json({ error: "人工暂停请求无法确认；请核对历史，勿自动重试" }, 502);
        }
    };
}

export const rssManualPauseRoutes = new Hono<Env>();
rssManualPauseRoutes.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
});
rssManualPauseRoutes.get(
    "/",
    handler(() => getRssManualPauseAvailability()),
);
rssManualPauseRoutes.post(
    "/preview",
    handler(async (c) => previewRssManualPause(c.get("userId"), await body(c))),
);
rssManualPauseRoutes.post(
    "/confirm",
    handler(async (c) => confirmRssManualPause(c.get("userId"), await body(c))),
);
