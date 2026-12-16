import { describe, expect, it } from "vitest";
import { COUNTED_TABLES, compareRestore, type DatabaseFacts, type RestoredFacts } from "./restoreCheck.js";

const rows = Object.fromEntries(COUNTED_TABLES.map((t) => [t, 10]));
const source: DatabaseFacts = { migrations: 14, auditEventsAtPoint: 42, rows };
const restored: RestoredFacts = {
  ...source,
  chains: [
    { chain: "org-a", check: { valid: true, events: 30 } },
    { chain: "user:b", check: { valid: true, events: 12 } },
  ],
};

describe("compareRestore", () => {
  it("passes a copy with the same schema, every audit event up to the point, and intact chains", () => {
    const verdict = compareRestore(source, restored);
    expect(verdict).toMatchObject({ ok: true, problems: [] });
    expect(verdict.report).toContain("audit chains intact: 2 of 2");
  });

  it("does not fail on other tables changing after the restore point", () => {
    const later = { ...source, rows: { ...rows, documents: 11, audit_events: 50 } };
    expect(compareRestore(later, restored).ok).toBe(true);
  });

  it("fails a copy missing audit events from before the restore point", () => {
    const verdict = compareRestore(source, { ...restored, auditEventsAtPoint: 41 });
    expect(verdict.ok).toBe(false);
    expect(verdict.problems).toEqual(["audit events before the restore point: 41 restored, the source has 42"]);
  });

  it("fails a copy on a different schema version", () => {
    expect(compareRestore(source, { ...restored, migrations: 13 }).problems).toEqual([
      "schema: 13 migrations restored, the source has 14",
    ]);
  });

  it("fails a copy with a broken audit chain, naming the chain and where it breaks", () => {
    const broken: RestoredFacts = {
      ...restored,
      chains: [...restored.chains, { chain: "org-c", check: { valid: false, events: 4, brokenAt: 5, reason: "edited" } }],
    };
    const verdict = compareRestore(source, broken);
    expect(verdict.problems).toEqual(["audit chain org-c: edited at event 5"]);
    expect(verdict.report).toContain("audit chains intact: 2 of 3");
  });
});
