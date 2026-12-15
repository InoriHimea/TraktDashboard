import { createHmac } from "node:crypto";

// An opaque selector revision, not authentication. A list fetched for an old
// connection must never authorize binding an account on its replacement.
export function jellyfinDeleteBindingRevision(
    userId: number,
    url: string | null | undefined,
    encryptedKey: string | null | undefined,
    boundUserId: string | null | undefined,
    enabled: boolean | undefined,
    libraryIds: string | null | undefined,
    secret: string,
): string | null {
    if (!Number.isSafeInteger(userId) || userId <= 0 || !url || !encryptedKey || !secret) {
        return null;
    }
    return createHmac("sha256", secret)
        .update(
            JSON.stringify([
                "jellyfin-delete-binding-v2",
                userId,
                url,
                encryptedKey,
                boundUserId ?? null,
                enabled ?? false,
                libraryIds ?? null,
            ]),
        )
        .digest("hex");
}
