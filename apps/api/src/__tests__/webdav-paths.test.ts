import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    deleteWebDAVFile,
    downloadWebDAVFile,
    ensureWebDAVFolder,
    listWebDAVBackups,
    uploadToWebDAV,
    type WebDAVConfig,
} from "../services/backup.js";

const cfg: WebDAVConfig = {
    url: "https://dav.example.test/remote.php/dav/files/fixture",
    username: "fixture-user",
    password: "fixture-password",
};
const root = "/remote.php/dav/files/fixture/MediaDashBackups/";
const nativeFetch = globalThis.fetch;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
    fetchMock = vi.fn().mockImplementation(() => Promise.resolve(new Response("fixture")));
    vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const targets = [
    ["same-origin wrong root", "/other/MediaDashBackups/backup.gz"],
    ["substring in a nested wrong root", "/other/deep/MediaDashBackups/backup.gz"],
    ["sibling directory", `${root.slice(0, -1)}-other/backup.gz`],
    ["backup directory", root],
    ["backup directory without slash", root.slice(0, -1)],
    ["nested directory", `${root}nested/`],
    ["directory with gzip-like name", `${root}nested.gz/`],
    ["encoded slash", `${root}nested%2f..%2fbackup.gz`],
    ["encoded backslash", `${root}nested%5c..%5cbackup.gz`],
    ["double encoded slash", `${root}nested%252f..%252fbackup.gz`],
    ["split escape bytes", `${root}nested%25%32%66..%252fbackup.gz`],
    ["double encoded dot segment", `${root}%252e%252e/backup.gz`],
    ["raw dot segment erased by URL", `${root}../MediaDashBackups/backup.gz`],
    ["encoded dot segment erased by URL", `${root}%2e%2e/MediaDashBackups/backup.gz`],
    ["mixed dot segment", `${root}.%2e/MediaDashBackups/backup.gz`],
    ["dot segment with trailing space", `${root}..%20/backup.gz`],
    ["matrix parameter dot segment", `${root}..;ignored/backup.gz`],
    ["duplicate separator", `${root}nested//backup.gz`],
    ["raw backslash", `${root}nested\\..\\backup.gz`],
    ["raw control stripped by URL", `${root}backup.gz\n`],
    ["encoded NUL", `${root}backup%00.gz`],
    ["double encoded control", `${root}backup%250d.gz`],
    ["encoded DEL", `${root}backup%7f.gz`],
    ["invalid UTF-8", `${root}backup%C0%AF.gz`],
    ["malformed percent", `${root}backup%zz.gz`],
    ["query", `${root}backup.gz?other=1`],
    ["empty query", `${root}backup.gz?`],
    ["fragment", `${root}backup.gz#other`],
    ["empty fragment", `${root}backup.gz#`],
    ["encoded routing separator", `${root}backup%253fother.gz`],
    ["URL credentials", `https://other:fixture@dav.example.test${root}backup.gz`],
    ["different origin", `https://other.example.test${root}backup.gz`],
];
const deepDot = "%2e%2e"
    .replaceAll("%", "%25")
    .replaceAll("%", "%25")
    .replaceAll("%", "%25")
    .replaceAll("%", "%25");
targets.push(["excessively nested encoding", `${root}${deepDot}/backup.gz`]);

for (const [method, operation] of [
    ["GET", downloadWebDAVFile],
    ["DELETE", deleteWebDAVFile],
] as const) {
    describe(`WebDAV ${method} path boundary`, () => {
        it.each(targets)("rejects %s before fetch", async (_name, target) => {
            await expect(operation(cfg, target)).rejects.toThrow();
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it.each([
            [`${root}backup.gz`, `https://dav.example.test${root}backup.gz`],
            [
                `https://dav.example.test${root}backup.gz`,
                `https://dav.example.test${root}backup.gz`,
            ],
            ["backup.gz", `https://dav.example.test${root}backup.gz`],
            ["nested/backup.gz", `https://dav.example.test${root}nested/backup.gz`],
            [
                `${root}%E5%A4%87%E4%BB%BD%20file%25.gz`,
                `https://dav.example.test${root}%E5%A4%87%E4%BB%BD%20file%25.gz`,
            ],
        ])("accepts an in-root reference %s", async (target, expected) => {
            await operation(cfg, target);
            expect(fetchMock).toHaveBeenCalledWith(
                expected,
                expect.objectContaining({ redirect: "error" }),
            );
        });

        it("treats the configured multi-level URL as a directory with or without trailing slash", async () => {
            await operation({ ...cfg, url: `${cfg.url}/` }, `${root}backup.gz`);
            expect(fetchMock).toHaveBeenCalledWith(
                `https://dav.example.test${root}backup.gz`,
                expect.anything(),
            );
        });

        it("accepts equivalent percent hex case without decoding the containment prefix", async () => {
            const encodedCfg = { ...cfg, url: "https://dav.example.test/dav/%E7%94%A8%E6%88%B7" };
            const target = "/dav/%e7%94%a8%e6%88%b7/MediaDashBackups/backup.gz";
            await operation(encodedCfg, target);
            expect(fetchMock).toHaveBeenCalledWith(
                `https://dav.example.test${target}`,
                expect.anything(),
            );
        });
    });
}

describe("WebDAV uploads and configuration", () => {
    it.each([
        "",
        ".",
        "..",
        "../backup.gz",
        "nested/backup.gz",
        "nested\\backup.gz",
        "bad%2fbackup.gz",
        "bad\n.gz",
        "bad?.gz",
        "bad#.gz",
        "bad;.gz",
    ])("validates an invalid leaf filename before MKCOL: %j", async (filename) => {
        await expect(uploadToWebDAV(cfg, Buffer.from("fixture"), filename)).rejects.toThrow();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("encodes a legitimate Unicode, space and literal percent leaf once", async () => {
        const filename = "备份 100%.gz";
        await uploadToWebDAV(cfg, Buffer.from("fixture"), filename);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock).toHaveBeenNthCalledWith(
            1,
            `https://dav.example.test${root}`,
            expect.objectContaining({ method: "MKCOL", redirect: "error" }),
        );
        expect(fetchMock).toHaveBeenLastCalledWith(
            `https://dav.example.test${root}${encodeURIComponent(filename)}`,
            expect.objectContaining({ method: "PUT", redirect: "error" }),
        );
    });

    it.each([
        "ftp://dav.example.test/dav",
        "https://user:fixture@dav.example.test/dav",
        "https://dav.example.test/dav?",
        "https://dav.example.test/dav#",
        "https://dav.example.test/dav/../dav",
        "https://dav.example.test/dav/%2e%2e/dav",
        "https://dav.example.test/dav%252fother",
        "https://dav.example.test/dav\n",
    ])("rejects an ambiguous configured root before any request: %s", async (url) => {
        const invalid = { ...cfg, url };
        await expect(ensureWebDAVFolder(invalid)).rejects.toThrow();
        await expect(listWebDAVBackups(invalid)).rejects.toThrow();
        await expect(
            uploadToWebDAV(invalid, Buffer.from("fixture"), "backup.gz"),
        ).rejects.toThrow();
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe("WebDAV PROPFIND href validation", () => {
    const response = (href: string, properties = "") =>
        `<D:response><D:href>${href}</D:href><D:propstat><D:prop>${properties}</D:prop></D:propstat></D:response>`;

    it.each([
        ["DAV prefix", "<D:collection/>"],
        ["alternate prefix", '<x:collection xmlns:x="DAV:"/>'],
        ["default namespace", '<collection xmlns="DAV:"/>'],
        ["Unicode prefix", '<目录:collection xmlns:目录="DAV:"/>'],
    ])("never treats an explicitly marked collection as a file: %s", async (_label, marker) => {
        const xml = `<D:multistatus xmlns:D="DAV:">${response(`${root}archive.gz`, `<D:resourcetype>${marker}</D:resourcetype>`)}</D:multistatus>`;
        fetchMock.mockResolvedValue(new Response(xml, { status: 207 }));
        expect(await listWebDAVBackups(cfg)).toEqual([]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("skips malformed/outside/collection entries, decodes XML text separately, and preserves valid files", async () => {
        const xml = `<D:multistatus xmlns:D="DAV:">${[
            response(`${root}bad%zz.gz`),
            response(`${root}bad%FF.gz`),
            response("/other/MediaDashBackups/outside.gz"),
            response(`https://other.example.test${root}outside.gz`),
            response(`${root}%252e%252e/outside.gz`),
            response(`${root}nested&#47;..&#47;..&#47;outside.gz`),
            response(`${root}folder.gz/`),
            response(`${root}collection.gz`, "<D:resourcetype><D:collection/></D:resourcetype>"),
            response(
                `${root}backup%20file%25.gz`,
                "<D:getcontentlength>12</D:getcontentlength><D:creationdate>2026-01-01T00:00:00Z</D:creationdate>",
            ),
            response("relative.gz", "<D:creationdate>2026-02-01T00:00:00Z</D:creationdate>"),
            response(`${root}a&amp;b.gz`, "<D:creationdate>2026-03-01T00:00:00Z</D:creationdate>"),
        ].join("")}</D:multistatus>`;
        fetchMock.mockResolvedValue(new Response(xml, { status: 207 }));
        const files = await listWebDAVBackups(cfg);
        expect(files.map((file) => file.name)).toEqual([
            "a&b.gz",
            "relative.gz",
            "backup file%.gz",
        ]);
        expect(files.map((file) => file.fileId)).toEqual([
            `https://dav.example.test${root}a&b.gz`,
            `https://dav.example.test${root}relative.gz`,
            `https://dav.example.test${root}backup%20file%25.gz`,
        ]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledWith(
            `https://dav.example.test${root}`,
            expect.objectContaining({ method: "PROPFIND", redirect: "error" }),
        );
    });
});

const actions = [
    ["MKCOL", (config: WebDAVConfig) => ensureWebDAVFolder(config)],
    ["PUT", (config: WebDAVConfig) => uploadToWebDAV(config, Buffer.from("fixture"), "backup.gz")],
    ["PROPFIND", (config: WebDAVConfig) => listWebDAVBackups(config)],
    ["GET", (config: WebDAVConfig) => downloadWebDAVFile(config, "backup.gz")],
    ["DELETE", (config: WebDAVConfig) => deleteWebDAVFile(config, "backup.gz")],
] as const;

describe("WebDAV redirect policy", () => {
    it.each(actions)("passes redirect:error for %s", async (_method, action) => {
        await action(cfg);
        for (const [, init] of fetchMock.mock.calls)
            expect(init).toMatchObject({ redirect: "error" });
    });

    it.each(actions)(
        "does not accept a mocked redirect as success for %s",
        async (_method, action) => {
            fetchMock.mockResolvedValue(
                new Response(null, {
                    status: 302,
                    headers: { Location: "https://other.example.test/outside" },
                }),
            );
            await expect(action(cfg)).rejects.toThrow();
            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: "error" });
        },
    );

    it("native fetch never follows a same-origin redirect outside the backup root (loopback fixture only)", async () => {
        let inside = 0;
        let outside = 0;
        const server = createServer((request, response) => {
            if (request.url?.startsWith("/fixture/MediaDashBackups")) {
                inside += 1;
                response.writeHead(302, { Location: "/outside" });
            } else {
                outside += 1;
                response.writeHead(200);
            }
            response.end();
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        try {
            vi.stubGlobal("fetch", nativeFetch);
            const fixture = {
                ...cfg,
                url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/fixture`,
            };
            for (const [, action] of actions) await expect(action(fixture)).rejects.toThrow();
            expect(inside).toBe(actions.length);
            expect(outside).toBe(0);
        } finally {
            server.closeAllConnections();
            await new Promise<void>((resolve, reject) =>
                server.close((error) => (error ? reject(error) : resolve())),
            );
        }
    });
});
