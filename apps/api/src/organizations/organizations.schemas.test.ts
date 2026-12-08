import { describe, it, expect } from "vitest";
import { createOrganizationBody } from "./organizations.schemas.js";

const valid = { name: "Acme Inc", slug: "acme-inc" };
const slugOk = (slug: string) => createOrganizationBody.safeParse({ ...valid, slug }).success;

describe("createOrganizationBody", () => {
  it("trims the name and strips unknown fields such as ownerId", () => {
    expect(createOrganizationBody.parse({ ...valid, name: "  Acme Inc ", ownerId: "x" })).toEqual(valid);
  });

  it("accepts names in any script, and rejects blank or oversized ones", () => {
    expect(createOrganizationBody.safeParse({ ...valid, name: "株式会社アトラス" }).success).toBe(true);
    expect(createOrganizationBody.safeParse({ ...valid, name: "   " }).success).toBe(false);
    expect(createOrganizationBody.safeParse({ ...valid, name: "x".repeat(101) }).success).toBe(false);
  });

  it("accepts url-safe slugs from 3 to 50 characters", () => {
    for (const s of ["abc", "acme-2", "a-b-c", "x".repeat(50)]) expect(slugOk(s), s).toBe(true);
  });

  it("rejects slugs that are the wrong length or not url-safe", () => {
    for (const s of ["ab", "x".repeat(51), "Acme", "a--b", "-acme", "acme-", "a b c", "a/b", "acmé", "acme\n"]) {
      expect(slugOk(s), JSON.stringify(s)).toBe(false);
    }
  });
});
