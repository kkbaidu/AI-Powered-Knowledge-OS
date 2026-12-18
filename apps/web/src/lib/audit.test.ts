import { describe, expect, it } from "vitest";
import { chainSummary, describeEvent } from "./audit";
import type { AuditEvent } from "./types";

const ama = { id: "u1", email: "ama@example.com", displayName: "Ama" };
const kofi = { id: "u2", email: "kofi@example.com", displayName: null };

const event = (action: string, metadata: Record<string, unknown> = {}, extra: Partial<AuditEvent> = {}): AuditEvent => ({
  id: "e",
  seq: 1,
  occurredAt: "2026-12-14T10:00:00.000Z",
  action,
  actor: ama,
  subject: null,
  target: null,
  metadata,
  ip: null,
  ...extra,
});

const text = (e: AuditEvent) => describeEvent(e).map((p) => (typeof p === "string" ? p : `[${p.name}]`)).join("");

describe("describeEvent", () => {
  it("names the people involved, by display name, else email", () => {
    expect(text(event("member.role_changed", { role: { from: "Viewer", to: "Admin" } }, { subject: kofi }))).toBe(
      "[Ama] changed [kofi@example.com]’s role from Viewer to Admin",
    );
  });

  it("says Someone when nobody was signed in, and marks a deleted account", () => {
    expect(text(event("document.deleted", { name: "a.md" }, { actor: null }))).toBe("[Someone] deleted [a.md]");
    expect(text(event("member.left", {}, { actor: { id: "x", email: null, displayName: null } }))).toBe(
      "[A deleted account] left the organization",
    );
  });

  it("says who handed the organization to whom", () => {
    expect(text(event("organization.ownership_transferred", {}, { subject: kofi }))).toBe("[Ama] made [kofi@example.com] the owner");
  });

  it("says what happened to a workspace's Google Drive", () => {
    expect(text(event("drive.connected", { workspace: "Policies", googleEmail: "ama@example.com", reconnected: false }))).toBe(
      "[Ama] connected Google Drive to [Policies] as ama@example.com",
    );
    expect(text(event("drive.folder_chosen", { workspace: "Policies", folder: "HR" }))).toBe("[Ama] chose the Drive folder [HR] for [Policies]");
    expect(text(event("drive.disconnected", { workspace: "Policies" }))).toBe("[Ama] disconnected Google Drive from [Policies]");
  });

  it("puts several workspace changes in one sentence", () => {
    expect(text(event("workspace.updated", { workspace: "Handbook", name: { from: "Policies", to: "Handbook" }, archived: { from: false, to: true } }))).toBe(
      "[Ama] renamed the workspace [Policies] to [Handbook] and archived it",
    );
    expect(text(event("workspace.updated", { workspace: "Handbook", visibility: { from: "organization", to: "private" } }))).toBe(
      "[Ama] made [Handbook] private",
    );
  });

  it("tells an agent's note apart from an upload", () => {
    expect(text(event("document.uploaded", { name: "Summary.md", workspace: "HR", origin: "agent" }))).toBe(
      "[Ama] approved an agent saving [Summary.md] to [HR]",
    );
  });

  it("says what was read again, one document or a workspace's", () => {
    expect(text(event("document.reprocessed", { name: "Pay.docx", workspace: "HR", count: 1 }))).toBe("[Ama] had [Pay.docx] read again");
    expect(text(event("document.reprocessed", { workspace: "HR", count: 3 }))).toBe("[Ama] had 3 documents read again in [HR]");
  });

  it("still shows an action it does not know", () => {
    expect(text(event("billing.changed"))).toBe("[Ama] billing.changed");
  });
});

describe("chainSummary", () => {
  it("reports an intact chain and where a broken one breaks", () => {
    expect(chainSummary({ valid: true, events: 1 })).toBe("Intact: 1 event checked, none changed or removed.");
    expect(chainSummary({ valid: false, events: 11, brokenAt: 12, reason: "edited" })).toBe(
      "Event 12 was changed after it was recorded. 11 events before it are intact.",
    );
  });
});
