import type { DeletionInventory, DeletionLeaf } from "../services/jellyfin-delete-snapshot.js";
import { SEASON_DELETE_BUFFER_DAYS } from "./jellyfin-auto-delete-rules.js";

export interface LocalDeletionEpisode {
    tmdbId: number | null;
    seasonNumber: number;
    episodeNumber: number;
    watched: boolean;
}

export class DeleteSafetyError extends Error {
    constructor(reason: string) {
        super(reason);
        this.name = "DeleteSafetyError";
    }
}

type SafetyReason =
    | "INVALID_SELECTION"
    | "INVALID_NOW"
    | "INVALID_SHOW"
    | "SHOW_NOT_ENDED"
    | "INVALID_SEASONS"
    | "SHOW_TOTALS_MISMATCH"
    | "EMPTY_REGULAR_SEASON"
    | "SEASON_DETAILS_MISMATCH"
    | "INVALID_METADATA_EPISODE"
    | "DUPLICATE_METADATA_EPISODE"
    | "INVALID_AIR_DATE"
    | "EPISODE_BUFFER_NOT_ELAPSED"
    | "INVALID_LOCAL_EPISODE"
    | "DUPLICATE_LOCAL_EPISODE"
    | "LOCAL_EPISODE_MISMATCH"
    | "UNWATCHED_EPISODE"
    | "INVALID_INVENTORY"
    | "INVALID_INVENTORY_LEAF"
    | "DUPLICATE_INVENTORY_LEAF"
    | "INVENTORY_EPISODE_MISMATCH"
    | "NO_DELETION_LEAVES";

type VerifiedEpisodeLeaf = DeletionLeaf & {
    type: "Episode";
    seriesId: string;
    seasonNumber: number;
    episodeNumber: number;
};

const DAY_MS = 24 * 60 * 60 * 1000;

function reject(reason: SafetyReason): never {
    // 只输出固定 reason，绝不拼入网络对象、媒体路径或其它输入数据。
    throw new DeleteSafetyError(reason);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonnegativeInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNonemptyString(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

function position(seasonNumber: number, episodeNumber: number): string {
    return `${seasonNumber}:${episodeNumber}`;
}

function verifyAirDate(value: unknown, cutoffMs: number): void {
    if (
        typeof value !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
        value.startsWith("0000-")
    ) {
        reject("INVALID_AIR_DATE");
    }
    const airMs = Date.parse(`${value}T00:00:00.000Z`);
    // Date.parse 会把部分非法日期滚动到下个月，必须再做精确回读。
    if (!Number.isFinite(airMs) || new Date(airMs).toISOString().slice(0, 10) !== value) {
        reject("INVALID_AIR_DATE");
    }
    // 沿用已有规则的 strict less-than：恰好满 7 天仍不允许删除。
    if (!(airMs < cutoffMs)) reject("EPISODE_BUFFER_NOT_ELAPSED");
}

/**
 * 仅生成本次已逐集核验的 Episode 清单，不读网络/数据库、不写历史、不执行删除。
 * show/seasons 的 fresh 网络读取由调用方保证，不接受任何 fresh 标记代替验证。
 * 无法用本次 metadata 核验的库存条目（包括范围外条目）一律拒绝，不静默过滤。
 */
export function planShowLeafDeletion(input: {
    tmdbId: number;
    seasonNumber: number | null;
    show: unknown;
    seasons: unknown[];
    localEpisodes: LocalDeletionEpisode[];
    inventory: DeletionInventory;
    nowMs: number;
}): DeletionLeaf[] {
    if (
        !isRecord(input) ||
        !isPositiveInteger(input.tmdbId) ||
        (input.seasonNumber !== null && !isPositiveInteger(input.seasonNumber))
    ) {
        reject("INVALID_SELECTION");
    }
    if (!Number.isSafeInteger(input.nowMs) || !Number.isFinite(new Date(input.nowMs).getTime())) {
        reject("INVALID_NOW");
    }
    const { show, seasonNumber } = input;
    if (!isRecord(show) || show.id !== input.tmdbId || !Array.isArray(show.seasons)) {
        reject("INVALID_SHOW");
    }
    if (seasonNumber === null && show.status !== "Ended" && show.status !== "Canceled") {
        reject("SHOW_NOT_ENDED");
    }

    const seasonCounts = new Map<number, number>();
    let regularSeasonCount = 0;
    let regularEpisodeCount = 0;
    for (const season of show.seasons) {
        if (
            !isRecord(season) ||
            !isNonnegativeInteger(season.season_number) ||
            !isNonnegativeInteger(season.episode_count) ||
            seasonCounts.has(season.season_number)
        ) {
            reject("INVALID_SEASONS");
        }
        seasonCounts.set(season.season_number, season.episode_count);
        if (season.season_number > 0) {
            regularSeasonCount += 1;
            regularEpisodeCount += season.episode_count;
            if (seasonNumber === null && season.episode_count === 0) reject("EMPTY_REGULAR_SEASON");
        }
    }
    if (seasonNumber === null) {
        // TMDB 的这两个总数按正季核算；specials 独立核验，不能拿来补齐正季总数。
        if (
            !isPositiveInteger(show.number_of_seasons) ||
            !isPositiveInteger(show.number_of_episodes) ||
            !Number.isSafeInteger(regularEpisodeCount) ||
            show.number_of_seasons !== regularSeasonCount ||
            show.number_of_episodes !== regularEpisodeCount
        ) {
            reject("SHOW_TOTALS_MISMATCH");
        }
    } else if (!seasonCounts.has(seasonNumber) || seasonCounts.get(seasonNumber) === 0) {
        reject("SEASON_DETAILS_MISMATCH");
    }

    if (!Array.isArray(input.seasons)) reject("SEASON_DETAILS_MISMATCH");
    const detailNumbers = new Set<number>();
    const metadataByPosition = new Map<string, number>();
    const metadataIds = new Set<number>();
    const cutoffMs = input.nowMs - SEASON_DELETE_BUFFER_DAYS * DAY_MS;
    for (const detail of input.seasons) {
        if (
            !isRecord(detail) ||
            !isNonnegativeInteger(detail.season_number) ||
            detailNumbers.has(detail.season_number) ||
            !seasonCounts.has(detail.season_number) ||
            (seasonNumber !== null && detail.season_number !== seasonNumber) ||
            !Array.isArray(detail.episodes)
        ) {
            reject("SEASON_DETAILS_MISMATCH");
        }
        const count = seasonCounts.get(detail.season_number);
        if (
            detail.episodes.length !== count ||
            (detail.episode_count !== undefined &&
                (!isNonnegativeInteger(detail.episode_count) || detail.episode_count !== count)) ||
            (detail.show_id !== undefined && detail.show_id !== input.tmdbId)
        ) {
            reject("SEASON_DETAILS_MISMATCH");
        }
        detailNumbers.add(detail.season_number);
        for (const episode of detail.episodes) {
            if (
                !isRecord(episode) ||
                !isPositiveInteger(episode.id) ||
                !isNonnegativeInteger(episode.season_number) ||
                episode.season_number !== detail.season_number ||
                !isPositiveInteger(episode.episode_number) ||
                (episode.show_id !== undefined && episode.show_id !== input.tmdbId)
            ) {
                reject("INVALID_METADATA_EPISODE");
            }
            const key = position(episode.season_number, episode.episode_number);
            if (metadataIds.has(episode.id) || metadataByPosition.has(key)) {
                reject("DUPLICATE_METADATA_EPISODE");
            }
            verifyAirDate(episode.air_date, cutoffMs);
            metadataIds.add(episode.id);
            metadataByPosition.set(key, episode.id);
        }
    }
    for (const [number, count] of seasonCounts) {
        if (
            (seasonNumber === null ? count > 0 : number === seasonNumber) &&
            !detailNumbers.has(number)
        ) {
            reject("SEASON_DETAILS_MISMATCH");
        }
    }

    if (!Array.isArray(input.localEpisodes)) reject("INVALID_LOCAL_EPISODE");
    const localByPosition = new Map<string, number>();
    const localIds = new Set<number>();
    for (const episode of input.localEpisodes) {
        if (!isRecord(episode) || !isNonnegativeInteger(episode.seasonNumber))
            reject("INVALID_LOCAL_EPISODE");
        // 指定正季时，不要求其它季的本地观看状态完整；但不能把所选集的 id 映射到别季。
        if (seasonNumber !== null && episode.seasonNumber !== seasonNumber) {
            if (isPositiveInteger(episode.tmdbId) && metadataIds.has(episode.tmdbId))
                reject("LOCAL_EPISODE_MISMATCH");
            continue;
        }
        if (!isPositiveInteger(episode.tmdbId) || !isPositiveInteger(episode.episodeNumber)) {
            reject("INVALID_LOCAL_EPISODE");
        }
        const key = position(episode.seasonNumber, episode.episodeNumber);
        if (localIds.has(episode.tmdbId) || localByPosition.has(key))
            reject("DUPLICATE_LOCAL_EPISODE");
        if (metadataByPosition.get(key) !== episode.tmdbId) reject("LOCAL_EPISODE_MISMATCH");
        if (episode.watched !== true) reject("UNWATCHED_EPISODE");
        localIds.add(episode.tmdbId);
        localByPosition.set(key, episode.tmdbId);
    }
    for (const [key, id] of metadataByPosition) {
        if (localByPosition.get(key) !== id) reject("LOCAL_EPISODE_MISMATCH");
    }

    const { inventory } = input;
    if (
        !isRecord(inventory) ||
        !isNonemptyString(inventory.seriesId) ||
        !Array.isArray(inventory.episodes)
    ) {
        reject("INVALID_INVENTORY");
    }
    const leaves: VerifiedEpisodeLeaf[] = [];
    const leafIds = new Set<string>();
    const leafTmdbIds = new Set<number>();
    const leafPositions = new Set<string>();
    for (const leaf of inventory.episodes) {
        if (
            !isRecord(leaf) ||
            leaf.type !== "Episode" ||
            !isNonemptyString(leaf.id) ||
            leaf.id === inventory.seriesId ||
            leaf.seriesId !== inventory.seriesId ||
            !isPositiveInteger(leaf.tmdbId) ||
            !isNonnegativeInteger(leaf.seasonNumber) ||
            !isPositiveInteger(leaf.episodeNumber) ||
            !isNonemptyString(leaf.fingerprint)
        ) {
            reject("INVALID_INVENTORY_LEAF");
        }
        const key = position(leaf.seasonNumber, leaf.episodeNumber);
        if (leafIds.has(leaf.id) || leafTmdbIds.has(leaf.tmdbId) || leafPositions.has(key)) {
            reject("DUPLICATE_INVENTORY_LEAF");
        }
        if (
            metadataByPosition.get(key) !== leaf.tmdbId ||
            localByPosition.get(key) !== leaf.tmdbId
        ) {
            reject("INVENTORY_EPISODE_MISMATCH");
        }
        leafIds.add(leaf.id);
        leafTmdbIds.add(leaf.tmdbId);
        leafPositions.add(key);
        // 显式复制值，既不返回容器，也不保留可被 inventory 后续追加/改写的引用。
        leaves.push({
            id: leaf.id,
            tmdbId: leaf.tmdbId,
            type: "Episode",
            seriesId: leaf.seriesId,
            seasonNumber: leaf.seasonNumber,
            episodeNumber: leaf.episodeNumber,
            fingerprint: leaf.fingerprint,
        });
    }
    if (leaves.length === 0) reject("NO_DELETION_LEAVES");
    return leaves.sort(
        (a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber,
    );
}
