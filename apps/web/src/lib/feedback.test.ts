import { describe, expect, it } from "vitest";
import { reasonsFor, share, timeAgo } from "./feedback";

describe("reasonsFor", () => {
  it("offers 'it's in our documents' only for a not-found answer", () => {
    expect(reasonsFor("not_found")).toEqual(["missed", "other"]);
    expect(reasonsFor("grounded")).not.toContain("missed");
    expect(reasonsFor(undefined)).toContain("wrong");
  });
});

describe("share", () => {
  it("rounds to a whole percent, and never calls some 0%", () => {
    expect(share(3, 120)).toBe("3%");
    expect(share(1, 400)).toBe("under 1%");
    expect(share(0, 50)).toBe("0%");
    expect(share(0, 0)).toBe("0%");
  });
});

describe("timeAgo", () => {
  const now = Date.UTC(2026, 11, 16, 12, 0, 0);
  it("says the nearest whole unit", () => {
    expect(timeAgo(new Date(now - 20_000).toISOString(), now)).toBe("just now");
    expect(timeAgo(new Date(now - 5 * 60_000).toISOString(), now)).toBe("5 minutes ago");
    expect(timeAgo(new Date(now - 3 * 3_600_000).toISOString(), now)).toBe("3 hours ago");
    expect(timeAgo(new Date(now - 86_400_000).toISOString(), now)).toBe("yesterday");
    expect(timeAgo(new Date(now - 12 * 86_400_000).toISOString(), now)).toBe("12 days ago");
  });
});
