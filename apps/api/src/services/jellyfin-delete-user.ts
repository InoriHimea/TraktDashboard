import type { JellyfinDeleteUser } from "@trakt-dashboard/types";
import { normalizeJellyfinDeleteUserId } from "../lib/jellyfin-delete-user-id.js";
import { jellyfinFetch, type JellyfinConfig } from "./jellyfin.js";
import {
    assertJellyfinDeletionLeafSnapshot,
    type DeletionLeaf,
} from "./jellyfin-delete-snapshot.js";

const FIELDS = "ProviderIds,ParentId,Path,DateCreated,MediaSources";
const MAX_USERS = 500;
const REQUEST_TIMEOUT_MS = 10_000;

type JsonObject = Record<string, unknown>;

function reject(reason: string): never {
    throw new Error(`Jellyfin deletion user check rejected: ${reason}`);
}

function object(value: unknown): JsonObject {
    if (!value || typeof value !== "object" || Array.isArray(value)) reject("invalid_response");
    return value as JsonObject;
}

function userId(value: unknown): string {
    const id = normalizeJellyfinDeleteUserId(value);
    if (!id) reject("invalid_user_id");
    return id;
}

async function getJson(cfg: JellyfinConfig, path: string): Promise<unknown> {
    try {
        const response = await jellyfinFetch(cfg, path, {
            method: "GET",
            headers: { "Cache-Control": "no-cache, no-store", Pragma: "no-cache" },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) reject("request_failed");
        return await response.json();
    } catch {
        // Never expose response bodies, URLs, account names or credentials in audit errors.
        reject("request_failed");
    }
}

function parseUser(value: unknown): JellyfinDeleteUser {
    const row = object(value);
    const id = userId(row.Id);
    if (typeof row.Name !== "string" || !row.Name.trim()) reject("invalid_user_name");
    const policy = object(row.Policy);
    if (typeof policy.IsDisabled !== "boolean") reject("unknown_user_policy");
    return { id, name: row.Name, disabled: policy.IsDisabled };
}

// Configuration discovery only: no default, username guessing, or users[0] fallback.
export async function fetchJellyfinDeleteUsers(cfg: JellyfinConfig): Promise<JellyfinDeleteUser[]> {
    const response = await getJson(cfg, "/Users");
    if (!Array.isArray(response) || response.length > MAX_USERS) reject("invalid_user_list");
    const users = response.map(parseUser);
    if (new Set(users.map((user) => user.id)).size !== users.length) reject("ambiguous_user_list");
    return users;
}

export async function assertJellyfinDeletionPlayed(
    cfg: JellyfinConfig,
    requestedUserId: string,
    leaves: readonly DeletionLeaf[],
    assertFresh: () => void,
): Promise<void> {
    const boundUserId = userId(requestedUserId);
    if (!Array.isArray(leaves) || !leaves.length || leaves.length > 20_000) {
        reject("invalid_leaf_set");
    }
    for (const leaf of leaves) {
        if (
            !leaf ||
            typeof leaf !== "object" ||
            typeof leaf.id !== "string" ||
            !/^[A-Za-z0-9_-]{1,128}$/.test(leaf.id)
        ) {
            reject("invalid_leaf_id");
        }
    }
    if (new Set(leaves.map((leaf) => leaf.id)).size !== leaves.length) {
        reject("ambiguous_leaf_set");
    }
    assertFresh();
    const user = parseUser(await getJson(cfg, `/Users/${boundUserId}`));
    assertFresh();
    if (user.id !== boundUserId || user.disabled) reject("bound_user_unavailable");

    for (const leaf of leaves) {
        assertFresh();
        const params = new URLSearchParams({ Fields: FIELDS, EnableUserData: "true" });
        const response = await getJson(
            cfg,
            `/Users/${boundUserId}/Items/${encodeURIComponent(leaf.id)}?${params}`,
        );
        assertFresh();
        assertJellyfinDeletionLeafSnapshot(leaf, response);
        const data = object(object(response).UserData);
        if (data.Played !== true) reject("not_explicitly_played");
        if (data.UserId !== undefined && userId(data.UserId) !== boundUserId) {
            reject("wrong_user_data");
        }
        if (data.ItemId !== undefined && data.ItemId !== leaf.id) reject("wrong_item_data");
    }
}
