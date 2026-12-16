import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createSecretBox } from "./secretBox.js";

describe("createSecretBox", () => {
  const box = createSecretBox(randomBytes(32));

  it("opens what it sealed, and never seals the same value the same way twice", () => {
    const a = box.seal("1//refresh-token", "drive");
    expect(box.open(a, "drive")).toBe("1//refresh-token");
    expect(box.seal("1//refresh-token", "drive")).not.toBe(a);
    expect(a).not.toContain("refresh");
  });

  it("refuses a value sealed for another purpose, by another key, or changed", () => {
    const sealed = box.seal("secret", "drive");
    expect(box.open(sealed, "cookie")).toBeNull();
    expect(createSecretBox(randomBytes(32)).open(sealed, "drive")).toBeNull();
    const parts = sealed.split(".");
    const flipped = Buffer.from(parts[3]!, "base64url");
    flipped[0]! ^= 1;
    expect(box.open([...parts.slice(0, 3), flipped.toString("base64url")].join("."), "drive")).toBeNull();
    expect(box.open("garbage", "drive")).toBeNull();
  });

  it("needs a 32-byte key", () => {
    expect(() => createSecretBox(randomBytes(16))).toThrow();
  });
});
