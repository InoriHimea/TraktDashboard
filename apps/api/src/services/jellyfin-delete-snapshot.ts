import { createHash } from "node:crypto";
import { jellyfinFetch, type JellyfinConfig } from "./jellyfin.js";

export interface DeletionLeaf {
    id: string;
    tmdbId: number;
    type: "Episode" | "Movie";
    seriesId: string | null;
    seasonNumber: number | null;
    episodeNumber: number | null;
    fingerprint: string;
}

export interface DeletionInventory {
    seriesId: string;
    episodes: DeletionLeaf[];
}

type JsonObject = Record<string, unknown>;
type ItemType = "Series" | DeletionLeaf["type"];
type Scalar = string | number | boolean | null;

// 超限意味着无法证明完整性，必须拒绝，不能截断后继续删除。
const PAGE_SIZE = 200;
const MAX_ITEMS_PER_QUERY = 20_000;
const MAX_LIBRARIES = 100;
const FIELDS = "ProviderIds,ParentId,Path,DateCreated,MediaSources";
const ERROR_PREFIX = "Jellyfin deletion snapshot rejected: ";

function reject(reason: string): never {
    // 不转抛 URL、响应正文、原始异常、路径或凭据。
    throw new Error(`${ERROR_PREFIX}${reason}`);
}

function object(value: unknown): JsonObject {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        reject("invalid_object");
    }
    return value as JsonObject;
}

function nonEmptyString(value: unknown): string {
    if (typeof value !== "string" || value.trim().length === 0) reject("invalid_string");
    for (const character of value) {
        const code = character.charCodeAt(0);
        if (code < 32 || code === 127) reject("invalid_string");
    }
    return value;
}

function identifier(value: unknown): string {
    // 下游删除回调可能直接拼接路径，不能仅依赖本模块 GET 的 URI 编码。
    if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) reject("invalid_id");
    return value;
}

function integer(value: unknown, minimum: number): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
        reject("invalid_integer");
    }
    return value;
}

function providerTmdbId(item: JsonObject): number {
    const value = object(item.ProviderIds).Tmdb;
    if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) reject("invalid_tmdb_id");
    return integer(Number(value), 1);
}

function typedItem(value: unknown, type: ItemType): JsonObject {
    const item = object(value);
    identifier(item.Id);
    if (item.Type !== type || item.IsFolder !== (type === "Series")) reject("invalid_item_type");
    return item;
}

async function getJson(cfg: JellyfinConfig, path: string): Promise<unknown> {
    try {
        const response = await jellyfinFetch(cfg, path, { method: "GET" });
        if (!response.ok) reject("request_failed");
        return await response.json();
    } catch {
        reject("request_failed");
    }
}

async function completePages(
    cfg: JellyfinConfig,
    path: string,
    parameters: Record<string, string>,
    type: ItemType,
): Promise<JsonObject[]> {
    const items: JsonObject[] = [];
    const seenIds = new Set<string>();
    let total: number | undefined;
    let start = 0;

    do {
        const params = new URLSearchParams({
            ...parameters,
            Fields: FIELDS,
            EnableTotalRecordCount: "true",
            StartIndex: String(start),
            Limit: String(PAGE_SIZE),
        });
        const page = object(await getJson(cfg, `${path}?${params}`));
        const count = integer(page.TotalRecordCount, 0);
        if (count > MAX_ITEMS_PER_QUERY) reject("inventory_limit");
        if (integer(page.StartIndex, 0) !== start) reject("page_start_changed");
        if (total !== undefined && count !== total) reject("page_total_changed");
        total = count;
        if (!Array.isArray(page.Items)) reject("missing_items");
        // 包括末页在内必须正好填满声明的范围；短页、空洞和越界均不可接受。
        if (page.Items.length !== Math.min(PAGE_SIZE, total - start)) reject("incomplete_page");

        for (const value of page.Items) {
            const item = typedItem(value, type);
            const id = identifier(item.Id);
            if (seenIds.has(id)) reject("duplicate_item_id");
            seenIds.add(id);
            items.push(item);
        }
        start += page.Items.length;
    } while (start < total);

    return items;
}

function authorizedLibraries(libraryIds: string[]): string[] {
    if (
        !Array.isArray(libraryIds) ||
        libraryIds.length === 0 ||
        libraryIds.length > MAX_LIBRARIES
    ) {
        reject("invalid_libraries");
    }
    const libraries = libraryIds.map(identifier);
    if (new Set(libraries).size !== libraries.length) reject("duplicate_library_id");
    return libraries;
}

async function uniqueLibraryItem(
    cfg: JellyfinConfig,
    libraries: string[],
    tmdbId: number,
    type: "Series" | "Movie",
): Promise<JsonObject> {
    const ids = new Set<string>();
    const tmdbIds = new Set<number>();
    let match: JsonObject | undefined;
    // 不使用旧的宽松映射接口，不因已经找到目标而跳过其余库。
    for (const library of libraries) {
        const items = await completePages(
            cfg,
            "/Items",
            {
                ParentId: library,
                IncludeItemTypes: type,
                Recursive: "true",
            },
            type,
        );
        for (const item of items) {
            const id = identifier(item.Id);
            const mappedTmdbId = providerTmdbId(item);
            if (ids.has(id)) reject("duplicate_item_id");
            if (tmdbIds.has(mappedTmdbId)) reject("ambiguous_tmdb_mapping");
            ids.add(id);
            tmdbIds.add(mappedTmdbId);
            if (mappedTmdbId === tmdbId) match = item;
        }
    }
    if (match === undefined) reject("item_not_found");
    return match;
}

function scalarProjection(value: JsonObject, keys: readonly string[]): Record<string, Scalar> {
    const result: Record<string, Scalar> = {};
    for (const key of keys) {
        const field = value[key] ?? null;
        if (
            field !== null &&
            typeof field !== "string" &&
            typeof field !== "boolean" &&
            (typeof field !== "number" || !Number.isFinite(field))
        ) {
            reject("invalid_media_metadata");
        }
        result[key] = field as Scalar;
    }
    return result;
}

function canonicalOrder<T>(values: T[]): T[] {
    return values
        .map((value) => {
            const key = JSON.stringify(value);
            if (typeof key !== "string") reject("invalid_media_metadata");
            return { value, key };
        })
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
        .map(({ value }) => value);
}

const SOURCE_FIELDS = [
    "Id",
    "Path",
    "Protocol",
    "Container",
    "Size",
    "ETag",
    "RunTimeTicks",
    "Type",
    "VideoType",
    "Video3DFormat",
    "IsoType",
    "IsRemote",
] as const;
const STREAM_FIELDS = [
    "Index",
    "Type",
    "Codec",
    "CodecTag",
    "Profile",
    "Level",
    "Path",
    "IsExternal",
    "Language",
    "Channels",
    "ChannelLayout",
    "SampleRate",
    "BitRate",
    "BitDepth",
    "Width",
    "Height",
    "AverageFrameRate",
    "RealFrameRate",
    "PixelFormat",
] as const;

function mediaSources(item: JsonObject) {
    if (
        !Array.isArray(item.MediaSources) ||
        item.MediaSources.length === 0 ||
        item.MediaSources.length > 32
    ) {
        reject("invalid_media_sources");
    }
    const ids = new Set<string>();
    const paths = new Set<string>();
    const sources = item.MediaSources.map((value: unknown) => {
        const source = object(value);
        const id = identifier(source.Id);
        const path = nonEmptyString(source.Path);
        if (ids.has(id) || paths.has(path)) reject("duplicate_media_source");
        ids.add(id);
        paths.add(path);
        let streams: Array<Record<string, Scalar>> | null = null;
        if (source.MediaStreams !== undefined) {
            if (!Array.isArray(source.MediaStreams) || source.MediaStreams.length > 256) {
                reject("invalid_media_streams");
            }
            streams = canonicalOrder(
                source.MediaStreams.map((stream: unknown) =>
                    scalarProjection(object(stream), STREAM_FIELDS),
                ),
            );
        }
        // 只投影稳定文件元数据；不包含 UserData、播放选择、转码 URL 等会话字段。
        return {
            ...scalarProjection(source, SOURCE_FIELDS),
            Id: id,
            Path: path,
            MediaStreams: streams,
        };
    });
    return canonicalOrder(sources);
}

function multiEpisodePath(path: string): boolean {
    const name = path.split(/[\\/]/).pop() ?? "";
    // 拒绝明确的 S01E01E02 / S01E01-E02 / S01E01-02 / 1x01-02 文件名。
    return (
        /(?:s\d{1,4}[ ._-]*e\d{1,4}|(?:^|[^a-z0-9])e\d{1,4})(?:[ ._-]*e\d{1,4}|[ ._]*-[ ._]*(?:e)?\d{1,4})(?![a-z0-9])/i.test(
            name,
        ) || /\d{1,4}x\d{1,4}(?:[ ._]*-[ ._]*(?:\d{1,4}x)?\d{1,4}|x\d{1,4})(?![a-z0-9])/i.test(name)
    );
}

function buildLeaf(
    value: unknown,
    type: DeletionLeaf["type"],
    expectedSeriesId: string | null,
    expectedSeason: number | null,
): { leaf: DeletionLeaf; paths: string[] } {
    const item = typedItem(value, type);
    const id = identifier(item.Id);
    const tmdbId = providerTmdbId(item);
    const parentId = identifier(item.ParentId);
    const path = nonEmptyString(item.Path);
    const dateCreated = nonEmptyString(item.DateCreated);
    if (!Number.isFinite(Date.parse(dateCreated))) reject("invalid_date_created");
    if (item.IndexNumberEnd !== undefined && item.IndexNumberEnd !== null)
        reject("multi_episode_item");

    let seriesId: string | null = null;
    let seasonNumber: number | null = null;
    let episodeNumber: number | null = null;
    if (type === "Episode") {
        seriesId = identifier(item.SeriesId);
        if (seriesId !== expectedSeriesId) reject("series_changed");
        seasonNumber = integer(item.ParentIndexNumber, 0);
        episodeNumber = integer(item.IndexNumber, 1);
        if (expectedSeason !== null && seasonNumber !== expectedSeason) reject("season_changed");
        if (multiEpisodePath(path)) reject("multi_episode_file");
    } else if (
        item.SeriesId != null ||
        item.ParentIndexNumber != null ||
        item.IndexNumber != null
    ) {
        reject("invalid_movie_identity");
    }

    const sources = mediaSources(item);
    const paths = new Set([path]);
    for (const source of sources ?? []) {
        const sourcePath = nonEmptyString(source.Path);
        if (type === "Episode" && multiEpisodePath(sourcePath)) reject("multi_episode_file");
        paths.add(sourcePath);
    }
    const fingerprint = createHash("sha256")
        .update(
            JSON.stringify({
                version: 1,
                id,
                tmdbId,
                type,
                isFolder: false,
                parentId,
                seriesId,
                seasonNumber,
                episodeNumber,
                indexNumberEnd: null,
                path,
                dateCreated,
                mediaSources: sources,
            }),
        )
        .digest("hex");
    return {
        leaf: { id, tmdbId, type, seriesId, seasonNumber, episodeNumber, fingerprint },
        paths: [...paths],
    };
}

export async function fetchJellyfinDeletionEpisodes(
    cfg: JellyfinConfig,
    libraryIds: string[],
    tmdbId: number,
    seasonNumber: number | null,
): Promise<DeletionInventory> {
    const libraries = authorizedLibraries(libraryIds);
    integer(tmdbId, 1);
    if (seasonNumber !== null) integer(seasonNumber, 0);
    const series = await uniqueLibraryItem(cfg, libraries, tmdbId, "Series");
    const seriesId = identifier(series.Id);
    // Even a single-season plan must detect a file shared with another season.
    // Validate the whole series before selecting leaves; never trust a filtered
    // page to establish that deleting one item cannot remove another item's file.
    const items = await completePages(
        cfg,
        `/Shows/${encodeURIComponent(seriesId)}/Episodes`,
        {},
        "Episode",
    );
    // 显式空清单也不能作为可执行删除快照。
    if (items.length === 0) reject("empty_episode_inventory");

    const coordinates = new Set<string>();
    const episodeTmdbIds = new Set<number>();
    const paths = new Set<string>();
    const episodes: DeletionLeaf[] = [];
    for (const item of items) {
        const built = buildLeaf(item, "Episode", seriesId, null);
        const coordinate = `${built.leaf.seasonNumber}:${built.leaf.episodeNumber}`;
        if (coordinates.has(coordinate)) reject("duplicate_episode_coordinate");
        if (episodeTmdbIds.has(built.leaf.tmdbId)) reject("ambiguous_episode_tmdb");
        coordinates.add(coordinate);
        episodeTmdbIds.add(built.leaf.tmdbId);
        for (const path of built.paths) {
            if (paths.has(path)) reject("shared_episode_file");
            paths.add(path);
        }
        episodes.push(built.leaf);
    }
    const selected =
        seasonNumber === null
            ? episodes
            : episodes.filter((episode) => episode.seasonNumber === seasonNumber);
    if (selected.length === 0) reject("empty_episode_inventory");
    return { seriesId, episodes: selected };
}

export async function fetchJellyfinDeletionMovie(
    cfg: JellyfinConfig,
    libraryIds: string[],
    tmdbId: number,
): Promise<DeletionLeaf> {
    const libraries = authorizedLibraries(libraryIds);
    integer(tmdbId, 1);
    const item = await uniqueLibraryItem(cfg, libraries, tmdbId, "Movie");
    return buildLeaf(item, "Movie", null, null).leaf;
}

function expectedLeaf(value: DeletionLeaf): DeletionLeaf {
    const leaf = object(value);
    const id = identifier(leaf.id);
    const tmdbId = integer(leaf.tmdbId, 1);
    if (leaf.type !== "Episode" && leaf.type !== "Movie") reject("invalid_leaf_type");
    if (typeof leaf.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(leaf.fingerprint)) {
        reject("invalid_fingerprint");
    }
    let seriesId: string | null = null;
    let seasonNumber: number | null = null;
    let episodeNumber: number | null = null;
    if (leaf.type === "Episode") {
        seriesId = identifier(leaf.seriesId);
        seasonNumber = integer(leaf.seasonNumber, 0);
        episodeNumber = integer(leaf.episodeNumber, 1);
    } else if (
        leaf.seriesId !== null ||
        leaf.seasonNumber !== null ||
        leaf.episodeNumber !== null
    ) {
        reject("invalid_movie_identity");
    }
    // 跨 await 前复制，避免调用者改动传入对象而改变核验目标。
    return {
        id,
        tmdbId,
        type: leaf.type,
        seriesId,
        seasonNumber,
        episodeNumber,
        fingerprint: leaf.fingerprint,
    };
}

export async function verifyJellyfinDeletionLeaf(
    cfg: JellyfinConfig,
    leaf: DeletionLeaf,
): Promise<void> {
    const expected = expectedLeaf(leaf);
    const item = await getJson(cfg, `/Items/${encodeURIComponent(expected.id)}`);
    assertJellyfinDeletionLeafSnapshot(expected, item);
}

export function assertJellyfinDeletionLeafSnapshot(leaf: DeletionLeaf, item: unknown): void {
    const expected = expectedLeaf(leaf);
    const current = buildLeaf(item, expected.type, expected.seriesId, expected.seasonNumber).leaf;
    if (
        current.id !== expected.id ||
        current.tmdbId !== expected.tmdbId ||
        current.type !== expected.type ||
        current.seriesId !== expected.seriesId ||
        current.seasonNumber !== expected.seasonNumber ||
        current.episodeNumber !== expected.episodeNumber ||
        current.fingerprint !== expected.fingerprint
    ) {
        reject("leaf_changed");
    }
    // 仅比较单叶元数据；不证明全集集合未变，也不提供 GET→DELETE 原子性。
}
