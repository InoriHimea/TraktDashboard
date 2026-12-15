import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appCors } from "../middleware/cors.js";

const webFile = (name: string) =>
    readFileSync(new URL(`../../../web/${name}`, import.meta.url), "utf8");
const rootFile = (name: string) =>
    readFileSync(new URL(`../../../../${name}`, import.meta.url), "utf8");

afterEach(() => vi.unstubAllEnvs());

describe("RSS ingress configuration contracts (not a running reverse proxy)", () => {
    it("routes the isolated plugin path to the API rather than the SPA in nginx", () => {
        const nginx = webFile("nginx.conf");
        const location = nginx.match(/location\s+\^~\s+\/rss-extension\/\s*\{([^}]+)\}/)?.[1];
        expect(location).toContain("proxy_pass http://api:3001/rss-extension/;");
        expect(location).not.toContain("try_files");
    });
    it("keeps the plugin surface reachable through the development origin", () => {
        expect(webFile("vite.config.ts")).toMatch(/"\/rss-extension"\s*:\s*\{\s*target:\s*apiBase/);
    });
    it.each(["RSS_NAS_ALLOWED_ORIGINS", "RSS_FEED_ALLOWED_ORIGINS"])(
        "declares %s as an opt-in operator variable in the example and compose files",
        (name) => {
            expect(rootFile(".env.example")).toMatch(new RegExp(`^${name}=$`, "m"));
            expect(rootFile("docker-compose.yml")).toContain(`${name}: \${${name}:-}`);
        },
    );
});

describe("application-level CORS separation", () => {
    it("uses the tested CORS middleware in the real entry point", () => {
        const entry = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
        expect(entry).toContain('import { appCors } from "./middleware/cors.js";');
        expect(entry).toContain('app.use("*", appCors);');
        expect(entry).not.toContain('import { cors } from "hono/cors";');
    });
    function application() {
        const app = new Hono();
        app.use("*", appCors);
        app.options("/rss-extension/templates", (c) => c.json({ isolated: true }));
        app.get("/api/example", (c) => c.json({ ok: true }));
        return app;
    }
    it("does not consume extension preflight or add full-session CORS headers", async () => {
        const response = await application().request("/rss-extension/templates", {
            method: "OPTIONS",
            headers: { Origin: "chrome-extension://" + "a".repeat(32) },
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ isolated: true });
        expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
        expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
    });
    it("preserves the ordinary dashboard origin and session CORS behavior", async () => {
        vi.stubEnv("FRONTEND_URL", "https://dash.example.test");
        const response = await application().request("/api/example", {
            headers: { Origin: "https://dash.example.test" },
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("Access-Control-Allow-Origin")).toBe(
            "https://dash.example.test",
        );
        expect(response.headers.get("Access-Control-Allow-Credentials")).toBe("true");
    });
});
