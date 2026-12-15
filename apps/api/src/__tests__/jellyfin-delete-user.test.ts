import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JellyfinConfig } from "../services/jellyfin.js";

const io = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../services/jellyfin.js", () => ({ jellyfinFetch: io.get }));
import {
    fetchJellyfinDeletionEpisodes,
    type DeletionLeaf,
} from "../services/jellyfin-delete-snapshot.js";
import {
    assertJellyfinDeletionPlayed,
    fetchJellyfinDeleteUsers,
} from "../services/jellyfin-delete-user.js";

type Item = Record<string, unknown>;
const A = "11111111222233334444555555555555";
const B = "aaaaaaaa222233334444555555555555";
const cfg: JellyfinConfig = { url: "https://synthetic-jellyfin.invalid", apiKey: "synthetic-key" };
const FIELDS = "ProviderIds,ParentId,Path,DateCreated,MediaSources";
let pending: Array<{
    path: string;
    body?: unknown;
    status?: number;
    invalidJson?: boolean;
    onRead?: () => void;
}>;
let failures: string[];
function key(path: string) {
    const url = new URL(path, cfg.url);
    url.searchParams.sort();
    return url.pathname + url.search;
}
function user(id = A): Item {
    return { Id: id, Name: "Synthetic account", Policy: { IsDisabled: false } };
}
function item(number = 1): Item {
    const path = `/synthetic/S01E${String(number).padStart(2, "0")}.mkv`;
    return {
        Id: `episode-${number}`,
        Type: "Episode",
        IsFolder: false,
        ProviderIds: { Tmdb: String(100 + number) },
        ParentId: "season-1",
        SeriesId: "series-1",
        ParentIndexNumber: 1,
        IndexNumber: number,
        Path: path,
        DateCreated: "2026-10-01T00:00:00.000Z",
        MediaSources: [{ Id: `source-${number}`, Path: path, Protocol: "File", Size: 123 }],
        UserData: { Played: true, UserId: A, ItemId: `episode-${number}` },
    };
}
function userItemPath(id: string, account = A) {
    return `/Users/${account}/Items/${id}?Fields=${FIELDS}&EnableUserData=true`;
}
async function leaves(items = [item()]): Promise<DeletionLeaf[]> {
    pending.push(
        {
            path: `/Items?ParentId=lib1&IncludeItemTypes=Series&Recursive=true&Fields=${FIELDS}&EnableTotalRecordCount=true&StartIndex=0&Limit=200`,
            body: {
                Items: [
                    {
                        Id: "series-1",
                        Type: "Series",
                        IsFolder: true,
                        ProviderIds: { Tmdb: "100" },
                    },
                ],
                TotalRecordCount: 1,
                StartIndex: 0,
            },
        },
        {
            path: `/Shows/series-1/Episodes?Fields=${FIELDS}&EnableTotalRecordCount=true&StartIndex=0&Limit=200`,
            body: { Items: items, TotalRecordCount: items.length, StartIndex: 0 },
        },
    );
    return (await fetchJellyfinDeletionEpisodes(cfg, ["lib1"], 100, 1)).episodes;
}
function planPlayed(body: Item, requestedId = String(body.Id)) {
    pending.push({ path: `/Users/${A}`, body: user() }, { path: userItemPath(requestedId), body });
}

beforeEach(() => {
    pending = [];
    failures = [];
    io.get
        .mockReset()
        .mockImplementation(async (configuration, path: string, init: RequestInit) => {
            const next = pending.shift();
            try {
                expect(configuration).toEqual(cfg);
                expect(init.method).toBe("GET");
                expect(init.body).toBeUndefined();
                if (path.startsWith("/Users")) {
                    expect(init.signal).toBeInstanceOf(AbortSignal);
                    expect(new Headers(init.headers).get("cache-control")).toBe(
                        "no-cache, no-store",
                    );
                    expect(new Headers(init.headers).get("pragma")).toBe("no-cache");
                }
                expect(next).toBeDefined();
                expect(key(path)).toBe(key(next!.path));
            } catch (error) {
                failures.push(String(error));
                throw error;
            }
            next!.onRead?.();
            if (next!.invalidJson) return new Response("not-json", { status: 200 });
            return Response.json(next!.body ?? {}, { status: next!.status ?? 200 });
        });
    vi.stubGlobal(
        "fetch",
        vi.fn(() => {
            failures.push("unmocked network");
            throw new Error("network forbidden");
        }),
    );
});
afterEach(() => {
    try {
        expect(failures).toEqual([]);
        expect(pending).toEqual([]);
        expect(fetch).not.toHaveBeenCalled();
    } finally {
        vi.unstubAllGlobals();
    }
});

describe("explicit deletion account discovery", () => {
    it("returns every stable account without choosing the first, even for equal names", async () => {
        pending.push({ path: "/Users", body: [user(B), user(A)] });
        await expect(fetchJellyfinDeleteUsers(cfg)).resolves.toEqual([
            { id: B, name: "Synthetic account", disabled: false },
            { id: A, name: "Synthetic account", disabled: false },
        ]);
    });
    it("does not hide disabled users or invent an account for an empty list", async () => {
        pending.push(
            { path: "/Users", body: [{ ...user(), Policy: { IsDisabled: true } }] },
            { path: "/Users", body: [] },
        );
        await expect(fetchJellyfinDeleteUsers(cfg)).resolves.toEqual([
            { id: A, name: "Synthetic account", disabled: true },
        ]);
        await expect(fetchJellyfinDeleteUsers(cfg)).resolves.toEqual([]);
    });
    it.each([
        ["non-array", {}],
        ["missing policy", [{ Id: A, Name: "A" }]],
        ["unknown disabled flag", [{ ...user(), Policy: {} }]],
        ["string disabled flag", [{ ...user(), Policy: { IsDisabled: "false" } }]],
        ["username identity", [{ ...user(), Id: "admin" }]],
        ["empty name", [{ ...user(), Name: " " }]],
        ["duplicate stable identity", [user(), user("11111111-2222-3333-4444-555555555555")]],
        ["oversized list", Array.from({ length: 501 }, () => user())],
    ])("rejects ambiguous discovery: %s", async (_name, body) => {
        pending.push({ path: "/Users", body });
        await expect(fetchJellyfinDeleteUsers(cfg)).rejects.toThrow(
            "Jellyfin deletion user check rejected",
        );
    });
    it("redacts HTTP and malformed JSON failures", async () => {
        pending.push(
            { path: "/Users", body: { secret: "not-for-error" }, status: 403 },
            { path: "/Users", invalidJson: true },
        );
        await expect(fetchJellyfinDeleteUsers(cfg)).rejects.toThrow("request_failed");
        await expect(fetchJellyfinDeleteUsers(cfg)).rejects.toThrow("request_failed");
    });
});

describe("bound-user played evidence on the fixed media snapshot", () => {
    it("requires scoped GETs and checks both identity and exact file metadata", async () => {
        const originals = [item(), item(2)];
        const fixed = await leaves(originals);
        pending.push(
            { path: `/Users/${A}`, body: user() },
            ...originals.map((body) => ({ path: userItemPath(String(body.Id)), body })),
        );
        const fresh = vi.fn();
        await expect(assertJellyfinDeletionPlayed(cfg, A, fixed, fresh)).resolves.toBeUndefined();
        expect(fresh).toHaveBeenCalledTimes(6);
        expect(io.get.mock.calls.slice(2).map((call) => String(call[1]))).toEqual([
            `/Users/${A}`,
            expect.stringContaining(`/Users/${A}/Items/episode-1?`),
            expect.stringContaining(`/Users/${A}/Items/episode-2?`),
        ]);
    });
    it("does not depend on optional UserData echo fields when the endpoint is user-scoped", async () => {
        const fixed = await leaves();
        planPlayed({ ...item(), UserData: { Played: true } });
        await expect(
            assertJellyfinDeletionPlayed(cfg, A, fixed, () => {}),
        ).resolves.toBeUndefined();
    });
    it.each([false, undefined, null, "true", 1, 0])(
        "rejects non-explicit Played at case %#",
        async (played) => {
            const fixed = await leaves();
            planPlayed({ ...item(), UserData: { Played: played } });
            await expect(assertJellyfinDeletionPlayed(cfg, A, fixed, () => {})).rejects.toThrow(
                "not_explicitly_played",
            );
        },
    );
    it.each([undefined, null, [], "played"])(
        "rejects unreadable UserData at case %#",
        async (data) => {
            const fixed = await leaves();
            planPlayed({ ...item(), UserData: data });
            await expect(assertJellyfinDeletionPlayed(cfg, A, fixed, () => {})).rejects.toThrow(
                "invalid_response",
            );
        },
    );
    it.each([
        ["wrong user", { Played: true, UserId: B }, "wrong_user_data"],
        ["wrong item", { Played: true, ItemId: "episode-2" }, "wrong_item_data"],
        ["unreadable user", { Played: true, UserId: "admin" }, "invalid_user_id"],
    ])("rejects %s data even when Played is true", async (_label, data, reason) => {
        const fixed = await leaves();
        planPlayed({ ...item(), UserData: data });
        await expect(assertJellyfinDeletionPlayed(cfg, A, fixed, () => {})).rejects.toThrow(
            String(reason),
        );
    });
    it.each([
        ["different user", user(B)],
        ["disabled", { ...user(), Policy: { IsDisabled: true } }],
        ["missing policy", { Id: A, Name: "Synthetic account" }],
        ["missing identity", { Name: "Synthetic account", Policy: { IsDisabled: false } }],
    ])("rejects %s rather than falling back to another account", async (_label, body) => {
        const fixed = await leaves();
        pending.push({ path: `/Users/${A}`, body });
        await expect(assertJellyfinDeletionPlayed(cfg, A, fixed, () => {})).rejects.toThrow(
            "Jellyfin deletion user check rejected",
        );
    });
    it.each([401, 403, 404, 500])("rejects user-specific HTTP %s", async (status) => {
        const fixed = await leaves();
        pending.push(
            { path: `/Users/${A}`, body: user() },
            { path: userItemPath("episode-1"), status },
        );
        await expect(assertJellyfinDeletionPlayed(cfg, A, fixed, () => {})).rejects.toThrow(
            "request_failed",
        );
    });
    it.each([
        ["item id", { Id: "episode-other" }],
        ["provider", { ProviderIds: { Tmdb: "999" } }],
        ["created time", { DateCreated: "2026-10-02T00:00:00.000Z" }],
        ["file path", { Path: "/synthetic/replaced.mkv" }],
        ["container", { IsFolder: true }],
    ])("does not accept true Played on changed %s", async (_label, changes) => {
        const fixed = await leaves();
        planPlayed({ ...item(), ...changes }, fixed[0]!.id);
        await expect(assertJellyfinDeletionPlayed(cfg, A, fixed, () => {})).rejects.toThrow(
            "Jellyfin deletion snapshot rejected",
        );
    });
    it("fails before any request if the binding or target set is invalid", async () => {
        await expect(assertJellyfinDeletionPlayed(cfg, "admin", [], () => {})).rejects.toThrow(
            "invalid_user_id",
        );
        await expect(assertJellyfinDeletionPlayed(cfg, A, [], () => {})).rejects.toThrow(
            "invalid_leaf_set",
        );
        await expect(
            assertJellyfinDeletionPlayed(cfg, A, [null as unknown as DeletionLeaf], () => {}),
        ).rejects.toThrow("invalid_leaf_id");
        expect(io.get).not.toHaveBeenCalled();
    });
    it("checks the same proof deadline after the account GET before reading any leaf", async () => {
        const fixed = await leaves();
        let expired = false;
        pending.push({
            path: `/Users/${A}`,
            body: user(),
            onRead: () => {
                expired = true;
            },
        });
        await expect(
            assertJellyfinDeletionPlayed(cfg, A, fixed, () => {
                if (expired) throw new Error("expired proof");
            }),
        ).rejects.toThrow("expired proof");
    });
});
