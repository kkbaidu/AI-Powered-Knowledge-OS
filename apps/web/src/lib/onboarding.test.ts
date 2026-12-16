import { describe, expect, it } from "vitest";
import { expiresIn, invitationToken, linkFromHash, personName, slugFrom } from "./onboarding";

describe("invitationToken", () => {
  it("reads the token from the link's fragment", () => {
    expect(invitationToken("#invitation=abc-123_x")).toBe("abc-123_x");
    expect(invitationToken("invitation=abc")).toBe("abc");
  });

  it("is null when there is none", () => {
    expect(invitationToken("")).toBeNull();
    expect(invitationToken("#invitation=")).toBeNull();
    expect(invitationToken("#other=1")).toBeNull();
  });
});

describe("linkFromHash", () => {
  it("knows each kind of emailed link", () => {
    expect(linkFromHash("#verify=v1")).toEqual({ kind: "verify", token: "v1" });
    expect(linkFromHash("#reset=r_1-x")).toEqual({ kind: "reset", token: "r_1-x" });
    expect(linkFromHash("#invitation=i1")).toEqual({ kind: "invitation", token: "i1" });
    expect(linkFromHash("#reset=")).toBeNull();
    expect(invitationToken("#verify=v1")).toBeNull();
  });
});

describe("slugFrom", () => {
  it("makes the API's slug from a name", () => {
    expect(slugFrom("Acme Legal")).toBe("acme-legal");
    expect(slugFrom("  Zürich & Co. — R&D  ")).toBe("zurich-co-r-d");
    expect(slugFrom("Acme Legal", "x7k2")).toBe("acme-legal-x7k2");
  });

  it("stays valid for names with no Latin letters, or very short or long ones", () => {
    const valid = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
    for (const name of ["東京チーム", "A", "!!!", "x".repeat(120)]) {
      const slug = slugFrom(name);
      expect(slug).toMatch(valid);
      expect(slug.length).toBeGreaterThanOrEqual(3);
      expect(slug.length).toBeLessThanOrEqual(50);
    }
  });
});

describe("expiresIn", () => {
  const now = new Date("2026-12-16T12:00:00Z");
  it("counts days left, rounded up", () => {
    expect(expiresIn("2026-12-23T11:59:00Z", now)).toBe("Expires in 7 days");
    expect(expiresIn("2026-12-18T11:00:00Z", now)).toBe("Expires in 2 days");
    expect(expiresIn("2026-12-17T11:00:00Z", now)).toBe("Expires within a day");
  });
});

it("names a person by display name, else email", () => {
  expect(personName({ displayName: "Ada", email: "ada@example.com" })).toBe("Ada");
  expect(personName({ displayName: null, email: "ada@example.com" })).toBe("ada@example.com");
});
