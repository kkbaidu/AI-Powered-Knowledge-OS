import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { createPostgresPool } from "../infra/postgres.js";
import { assertDatabaseReady } from "../test/integration.js";
import { COMMIT_MARGIN_MS, COUNTED_TABLES, collectFacts, collectRestoredFacts, compareRestore } from "./restoreCheck.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);

beforeAll(() => assertDatabaseReady(pool));
afterAll(() => pool.end());

describe("restore check against a real database", () => {
  it("reads the schema version, every counted table, and the audit chains", async () => {
    const facts = await collectRestoredFacts(db, new Date());
    expect(facts.migrations).toBeGreaterThan(0);
    expect(Object.keys(facts.rows)).toEqual([...COUNTED_TABLES]);
    for (const { check } of facts.chains) expect(check.valid).toBe(true);
  });

  it("passes a database compared with itself", async () => {
    const point = new Date();
    const verdict = compareRestore(await collectFacts(db, point), await collectRestoredFacts(db, point));
    expect(verdict.problems).toEqual([]);
  });

  it("leaves out audit events within the commit margin of the restore point", async () => {
    const { rows } = await pool.query<{ newest: Date | null }>("SELECT max(occurred_at) AS newest FROM audit_events");
    const newest = rows[0]!.newest;
    if (!newest) return; // nothing recorded yet in this database
    const atNewest = await collectFacts(db, newest);
    const pastMargin = await collectFacts(db, new Date(newest.getTime() + COMMIT_MARGIN_MS));
    expect(pastMargin.auditEventsAtPoint).toBeGreaterThan(atNewest.auditEventsAtPoint);
  });
});
