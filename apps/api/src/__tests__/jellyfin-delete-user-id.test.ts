import { describe, expect, it } from "vitest";
import { normalizeJellyfinDeleteUserId } from "../lib/jellyfin-delete-user-id.js";

describe("deletion user identity normalization", () => {
    it("canonicalizes a GUID without choosing a user or accepting a username", () => {
        expect(normalizeJellyfinDeleteUserId(" ABCDEF12-3456-7890-ABCD-EF1234567890 ")).toBe(
            "abcdef1234567890abcdef1234567890",
        );
        expect(normalizeJellyfinDeleteUserId("abcdef1234567890abcdef1234567890")).toBe(
            "abcdef1234567890abcdef1234567890",
        );
    });

    it.each([
        undefined,
        null,
        "",
        "  ",
        "admin",
        "me",
        "first-user",
        "0".repeat(32),
        "00000000-0000-0000-0000-000000000000",
        "a".repeat(31),
        "a".repeat(33),
        "g".repeat(32),
        "abcdef12/34567890abcdef1234567890",
        "abcdef1234567890abcdef1234567890?x=1",
        "a-bcdef1234567890abcdef1234567890",
        1,
        {},
        ["abcdef1234567890abcdef1234567890"],
    ])("rejects an unsupported identity at case %#", (value) => {
        expect(normalizeJellyfinDeleteUserId(value)).toBeNull();
    });
});
