import { z } from "zod";
import { parseNasRssListing, type NasRssTask } from "./rss-nas.js";
import { snapshotNasRssTask } from "./rss-nas-task-snapshot.js";

export interface NasRssPauseIo {
    list(): Promise<unknown>;
    postJson(path: "/do", body: string): Promise<unknown>;
}

export const rssPauseAuthorizationWindowSchema = z
    .object({
        notBefore: z.number().int().nonnegative().safe(),
        expiresAt: z.number().int().positive().safe(),
    })
    .strict()
    .refine((window) => window.expiresAt > window.notBefore);

export const rssPauseAuthorizationSignalSchema = z
    .instanceof(AbortSignal)
    .refine((signal) => typeof signal.aborted === "boolean");

export interface NasRssPauseIntent {
    allowPauseForThisCall?: boolean;
    acceptGlobalSchedulerRebuild?: boolean;
    authorizationWindow?: z.infer<typeof rssPauseAuthorizationWindowSchema>;
    // In-process revocation from the owner; never supplied in a client DTO.
    authorizationSignal?: AbortSignal;
}

export type NasRssPauseResult =
    | {
          status: "not_attempted";
          code:
              | "PAUSE_NOT_OPTED_IN"
              | "SCHEDULER_REBUILD_NOT_ACCEPTED"
              | "INVALID_INPUT"
              | "PRE_READ_FAILED"
              | "TARGET_NOT_UNIQUE"
              | "TARGET_UNSUPPORTED"
              | "SNAPSHOT_MISMATCH";
      }
    | { status: "disabled_observed_without_post" }
    | { status: "handler_ack_and_disabled_observed" }
    | {
          status: "uncertain";
          phase: "post" | "readback";
          code: "POST_EXCEPTION" | "ACK_UNACCEPTED" | "READBACK_FAILED" | "READBACK_MISMATCH";
      };

const taskIdSchema = z.number().int().min(1).max(2_147_483_647);
const snapshotSchema = z
    .object({
        id: taskIdSchema,
        name: z.string().max(200),
        addresses: z.array(z.string().min(1).max(4096)).length(1),
        parsers: z.array(taskIdSchema).length(1),
        interval: z.number().int().min(1).max(86400),
        uses: z.literal("D"),
        enabled: z.boolean(),
        include: z.string().max(6000),
        exclude: z.string().max(6000),
        filterMode: z.enum(["default", "none", "group"]),
        filterGroupId: taskIdSchema.nullable(),
        downloadSettingId: taskIdSchema.nullable(),
        savePath: z.string().max(4096),
        proxy: z.boolean(),
        configurationVerified: z.literal(true),
    })
    .strict()
    .refine((task) => (task.filterMode === "group") === (task.filterGroupId !== null));

const requestSchema = z
    .object({
        taskId: taskIdSchema,
        expectedTask: snapshotSchema,
        expectedConfigurationDigest: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
    })
    .strict()
    .refine((request) => request.taskId === request.expectedTask.id);
export type NasRssPauseRequest = z.infer<typeof requestSchema>;

function configurationMatches(rawListing: unknown, index: number, expected: string | undefined) {
    if (expected === undefined) return true;
    const rawTask = (rawListing as { data: { tasks: unknown[] } }).data.tasks[index];
    return snapshotNasRssTask(rawTask).configurationDigest === expected;
}

function sameSnapshot(left: NasRssTask, right: NasRssTask): boolean {
    return (
        left.id === right.id &&
        left.name === right.name &&
        left.addresses.length === right.addresses.length &&
        left.addresses.every((address, index) => address === right.addresses[index]) &&
        left.parsers.length === right.parsers.length &&
        left.parsers.every((parser, index) => parser === right.parsers[index]) &&
        left.interval === right.interval &&
        left.uses === right.uses &&
        left.enabled === right.enabled &&
        left.include === right.include &&
        left.exclude === right.exclude &&
        left.filterMode === right.filterMode &&
        left.filterGroupId === right.filterGroupId &&
        left.downloadSettingId === right.downloadSettingId &&
        left.savePath === right.savePath &&
        left.proxy === right.proxy &&
        left.configurationVerified === right.configurationVerified
    );
}

// Recognises only the saved handler's two own data fields, not the /do auth/dispatch chain.
function isPauseHandlerAck(value: unknown): boolean {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== 2 || !keys.includes("code") || !keys.includes("msg")) return false;
    const code = Object.getOwnPropertyDescriptor(value, "code");
    const message = Object.getOwnPropertyDescriptor(value, "msg");
    return (
        code !== undefined &&
        "value" in code &&
        code.value === 0 &&
        message !== undefined &&
        "value" in message &&
        message.value === ""
    );
}

/**
 * Unwired, injected-I/O pause orchestration. Intent is not authentication or season-scope proof.
 * Observations are discrete responses, not causal, fresh, atomic, or persistent-state guarantees.
 * No retry, compensation, durable deduplication, or default HTTP/credential factory is provided.
 */
export async function pauseNasRssTask(
    io: NasRssPauseIo,
    request: unknown,
    intent: NasRssPauseIntent = {},
): Promise<NasRssPauseResult> {
    let fixed: z.infer<typeof requestSchema>;
    let list: NasRssPauseIo["list"];
    let postJson: NasRssPauseIo["postJson"];
    let authorizationWindow: NasRssPauseIntent["authorizationWindow"];
    let authorizationSignal: AbortSignal | undefined;
    try {
        if (intent.allowPauseForThisCall !== true) {
            return { status: "not_attempted", code: "PAUSE_NOT_OPTED_IN" };
        }
        if (intent.acceptGlobalSchedulerRebuild !== true) {
            return { status: "not_attempted", code: "SCHEDULER_REBUILD_NOT_ACCEPTED" };
        }
        const parsed = requestSchema.safeParse(request);
        if (!parsed.success) return { status: "not_attempted", code: "INVALID_INPUT" };
        fixed = parsed.data;
        authorizationWindow = rssPauseAuthorizationWindowSchema
            .optional()
            .parse(intent.authorizationWindow);
        authorizationSignal = rssPauseAuthorizationSignalSchema
            .optional()
            .parse(intent.authorizationSignal);
        list = io.list.bind(io);
        postJson = io.postJson.bind(io);
    } catch {
        return { status: "not_attempted", code: "INVALID_INPUT" };
    }

    const hasLiveAuthorization = () => {
        if (authorizationSignal?.aborted) return false;
        if (!authorizationWindow) return true;
        const now = Date.now();
        return now >= authorizationWindow.notBefore && now < authorizationWindow.expiresAt;
    };
    if (!hasLiveAuthorization()) return { status: "not_attempted", code: "PAUSE_NOT_OPTED_IN" };

    let before: NasRssTask;
    try {
        const rawListing = await list();
        const listing = parseNasRssListing(rawListing);
        const matches = listing.tasks.filter((task) => task.id === fixed.taskId);
        if (matches.length !== 1) return { status: "not_attempted", code: "TARGET_NOT_UNIQUE" };
        const parsed = snapshotSchema.safeParse(matches[0]);
        if (!parsed.success) return { status: "not_attempted", code: "TARGET_UNSUPPORTED" };
        if (
            !configurationMatches(
                rawListing,
                listing.tasks.indexOf(matches[0]),
                fixed.expectedConfigurationDigest,
            )
        )
            return { status: "not_attempted", code: "SNAPSHOT_MISMATCH" };
        before = parsed.data;
    } catch {
        return { status: "not_attempted", code: "PRE_READ_FAILED" };
    }
    if (!sameSnapshot(before, fixed.expectedTask)) {
        return { status: "not_attempted", code: "SNAPSHOT_MISMATCH" };
    }
    if (before.enabled === false) return { status: "disabled_observed_without_post" };

    // Never merge caller data into this command: empty/falsy IDs may update every NAS task.
    const body = JSON.stringify({
        cmd: "check_userrss_task",
        data: { ids: [fixed.taskId], flag: "disable" },
    });
    // Recheck after every pre-write await. Expiration or revocation means no current opt-in, not an
    // uncertain POST: retain the claim/key and durably record that no command was sent.
    if (!hasLiveAuthorization()) return { status: "not_attempted", code: "PAUSE_NOT_OPTED_IN" };
    let reply: unknown;
    try {
        reply = await postJson("/do", body);
    } catch {
        return { status: "uncertain", phase: "post", code: "POST_EXCEPTION" };
    }
    try {
        if (!isPauseHandlerAck(reply)) {
            return { status: "uncertain", phase: "post", code: "ACK_UNACCEPTED" };
        }
    } catch {
        return { status: "uncertain", phase: "post", code: "ACK_UNACCEPTED" };
    }

    try {
        const rawListing = await list();
        const listing = parseNasRssListing(rawListing);
        const matches = listing.tasks.filter((task) => task.id === fixed.taskId);
        if (matches.length !== 1) {
            return { status: "uncertain", phase: "readback", code: "READBACK_MISMATCH" };
        }
        const parsed = snapshotSchema.safeParse(matches[0]);
        if (
            !parsed.success ||
            !sameSnapshot(parsed.data, { ...before, enabled: false }) ||
            !configurationMatches(
                rawListing,
                listing.tasks.indexOf(matches[0]),
                fixed.expectedConfigurationDigest,
            )
        ) {
            return { status: "uncertain", phase: "readback", code: "READBACK_MISMATCH" };
        }
    } catch {
        return { status: "uncertain", phase: "readback", code: "READBACK_FAILED" };
    }
    return { status: "handler_ack_and_disabled_observed" };
}
