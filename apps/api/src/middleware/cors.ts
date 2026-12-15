import { cors } from "hono/cors";
import { createMiddleware } from "hono/factory";

export const appCors = createMiddleware((c, next) => {
    // The restricted extension surface owns CORS, including unauthenticated preflight.
    if (c.req.path === "/rss-extension" || c.req.path.startsWith("/rss-extension/")) return next();
    return cors({
        origin: process.env.FRONTEND_URL || "http://localhost:5173",
        credentials: true,
        allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        allowHeaders: ["Content-Type", "Authorization"],
    })(c, next);
});
