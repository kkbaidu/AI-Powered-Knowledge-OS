import { describe, it, expect } from "vitest";
import { chainOf, eventHash, stableStringify } from "./audit.js";

const event = {
  id: "8a1f0f4e-2f7b-4c1a-9a43-3d1e5f4b2c10",
  chain: "org-1",
  seq: 2,
  organizationId: "org-1",
  occurredAt: new Date("2026-12-14T10:00:00.123Z"),
  actorUserId: "user-1",
  action: "member.role_changed",
  targetType: "user",
  targetId: "user-2",
  metadata: { role: { from: "Viewer", to: "Admin" } },
  ip: "203.0.113.7",
  requestId: "req-1",
  prevHash: "a".repeat(64),
};

describe("stableStringify", () => {
  it("gives the same text whatever order the keys come in, as jsonb does not keep it", () => {
    expect(stableStringify({ b: 1, a: { d: [2, { y: 1, x: 2 }], c: null } })).toBe(
      stableStringify({ a: { c: null, d: [2, { x: 2, y: 1 }] }, b: 1 }),
    );
  });
});

describe("eventHash", () => {
  it("changes when any field, or the link to the previous event, changes", () => {
    const original = eventHash(event);
    expect(eventHash({ ...event, metadata: { role: { to: "Admin", from: "Viewer" } } })).toBe(original);
    expect(eventHash({ ...event, metadata: { role: { from: "Viewer", to: "Owner" } } })).not.toBe(original);
    expect(eventHash({ ...event, actorUserId: "user-3" })).not.toBe(original);
    expect(eventHash({ ...event, occurredAt: new Date("2026-12-14T10:00:00.124Z") })).not.toBe(original);
    expect(eventHash({ ...event, prevHash: "b".repeat(64) })).not.toBe(original);
  });
});

describe("chainOf", () => {
  it("is the organization, or the person for account events", () => {
    expect(chainOf({ organizationId: "org-1" })).toBe("org-1");
    expect(chainOf({ organizationId: null, target: { type: "user", id: "u" } })).toBe("user:u");
    expect(() => chainOf({ organizationId: null })).toThrow();
  });
});
