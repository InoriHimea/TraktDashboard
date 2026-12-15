import { createHash } from "node:crypto";
import { z } from "zod";
import { parseNasRssListing, type NasRssTask } from "./rss-nas.js";

const id = z.number().int().min(1).max(2_147_483_647);
const detailSchema = z
    .object({
        id,
        name: z.string().max(200),
        address: z.array(z.string().min(1).max(4096)).length(1),
        parser: z.array(id).length(1),
        interval: z.union([z.number().int(), z.string().regex(/^[0-9]{1,5}$/)]),
        uses: z.literal("D"),
        uses_text: z.string().max(200),
        state: z.boolean(),
        proxy: z.boolean(),
        include: z.string().max(6000).nullable(),
        exclude: z.string().max(6000).nullable(),
        filter: z.union([z.string().max(32), z.number().int(), z.null()]),
        filter_name: z.string().max(200),
        download_setting: z.union([z.string().max(32), z.number().int(), z.null()]),
        save_path: z.string().max(4096),
        recognization: z.enum(["Y", "N"]),
        over_edition: z.union([z.boolean(), z.number().int(), z.string().max(32)]),
        sites: z.unknown(),
        filter_args: z.unknown(),
        counter: z.union([z.number().int().nonnegative(), z.string().max(64)]),
        update_time: z.string().max(64),
    })
    .strict();

export interface NasRssTaskSnapshot {
    task: NasRssTask & {
        configurationVerified: true;
        uses: "D";
        enabled: boolean;
        filterMode: "default" | "none" | "group";
    };
    configurationDigest: string;
}

// Only runtime counters and the separately compared enabled state are excluded.
// The digest binds configuration, not remote identity, season coverage or freshness.
export function snapshotNasRssTask(value: unknown): NasRssTaskSnapshot {
    try {
        const detail = detailSchema.parse(value);
        const task = parseNasRssListing({
            code: 0,
            data: { tasks: [detail], parsers: [] },
        }).tasks[0];
        if (!task.configurationVerified || task.enabled === null || task.filterMode === "unknown")
            throw new Error();
        let nodes = 0;
        function canonical(item: unknown, depth = 0): string {
            if (++nodes > 1024 || depth > 8) throw new Error();
            if (item === null || typeof item === "boolean") return JSON.stringify(item);
            if (typeof item === "number" && Number.isFinite(item)) return JSON.stringify(item);
            if (typeof item === "string" && item.length <= 6000) return JSON.stringify(item);
            if (Array.isArray(item)) {
                if (item.length > 128) throw new Error();
                return `[${item.map((v) => canonical(v, depth + 1)).join(",")}]`;
            }
            if (
                typeof item !== "object" ||
                !item ||
                Object.getPrototypeOf(item) !== Object.prototype
            )
                throw new Error();
            const keys = Object.keys(item).sort();
            if (keys.length > 64 || Reflect.ownKeys(item).length !== keys.length) throw new Error();
            return `{${keys
                .map((key) => {
                    const property = Object.getOwnPropertyDescriptor(item, key);
                    if (key.length > 200 || !property || !("value" in property)) throw new Error();
                    return `${JSON.stringify(key)}:${canonical(property.value, depth + 1)}`;
                })
                .join(",")}}`;
        }
        const configuration = Object.fromEntries(
            Object.entries(detail).filter(
                ([key]) => !["state", "counter", "update_time"].includes(key),
            ),
        );
        const wire = canonical(configuration);
        if (Buffer.byteLength(wire, "utf8") > 65_536) throw new Error();
        return {
            task: {
                ...task,
                configurationVerified: true,
                uses: "D",
                enabled: task.enabled,
                filterMode: task.filterMode,
            },
            configurationDigest: createHash("sha256")
                .update("rss-task-configuration-v1\n")
                .update(wire)
                .digest("hex"),
        };
    } catch {
        throw new Error("NAS任务完整配置不符合受控格式");
    }
}
