import { sql } from "drizzle-orm";
import { verifyChain, type ChainCheck } from "../audit/audit.js";
import type { DbExecutor } from "../db/client.js";

// Checks a database restored from backup against the one it was restored from (ADR-033).
// A restore that "completed" proves nothing: this proves the data in it is whole.
//
// Only audit_events can be compared exactly. It is append-only (a trigger refuses UPDATE
// and DELETE), so every event that existed at the restore point is still in the source,
// and must be in the restored copy. Other tables change after the restore point, so their
// counts are shown side by side for a person to read, never failed on.

// An event's occurred_at is set before its transaction commits, so an event stamped just
// before the restore point can commit just after it. Events this close to the point are
// left out of the comparison.
export const COMMIT_MARGIN_MS = 60_000;

// Counted on both sides, to show what the restore brought back. Fixed names, never input.
export const COUNTED_TABLES = [
  "organizations",
  "users",
  "workspaces",
  "documents",
  "document_chunks",
  "conversations",
  "messages",
  "agents",
  "agent_runs",
  "audit_events",
] as const;

export interface DatabaseFacts {
  /** Rows in drizzle.__drizzle_migrations: the schema version. */
  migrations: number;
  /** Audit events that occurred at or before the restore point, less the margin. */
  auditEventsAtPoint: number;
  rows: Record<string, number>;
}

export interface RestoredFacts extends DatabaseFacts {
  chains: { chain: string; check: ChainCheck }[];
}

const count = async (db: DbExecutor, query: ReturnType<typeof sql>): Promise<number> => {
  const { rows } = await db.execute<{ n: string }>(query);
  return Number(rows[0]!.n);
};

export async function collectFacts(db: DbExecutor, point: Date): Promise<DatabaseFacts> {
  const cutoff = new Date(point.getTime() - COMMIT_MARGIN_MS);
  const rows: Record<string, number> = {};
  for (const table of COUNTED_TABLES) {
    rows[table] = await count(db, sql`SELECT count(*) AS n FROM ${sql.identifier(table)}`);
  }
  return {
    migrations: await count(db, sql`SELECT count(*) AS n FROM drizzle.__drizzle_migrations`),
    auditEventsAtPoint: await count(db, sql`SELECT count(*) AS n FROM audit_events WHERE occurred_at <= ${cutoff}`),
    rows,
  };
}

export async function collectRestoredFacts(db: DbExecutor, point: Date): Promise<RestoredFacts> {
  const facts = await collectFacts(db, point);
  const { rows } = await db.execute<{ chain: string }>(sql`SELECT DISTINCT chain FROM audit_events ORDER BY chain`);
  const chains = [];
  for (const { chain } of rows) chains.push({ chain, check: await verifyChain(db, chain) });
  return { ...facts, chains };
}

export interface RestoreVerdict {
  ok: boolean;
  problems: string[];
  report: string[];
}

export function compareRestore(source: DatabaseFacts, restored: RestoredFacts): RestoreVerdict {
  const problems: string[] = [];
  if (restored.migrations !== source.migrations) {
    problems.push(`schema: ${restored.migrations} migrations restored, the source has ${source.migrations}`);
  }
  if (restored.auditEventsAtPoint !== source.auditEventsAtPoint) {
    problems.push(
      `audit events before the restore point: ${restored.auditEventsAtPoint} restored, the source has ${source.auditEventsAtPoint}`,
    );
  }
  for (const { chain, check } of restored.chains) {
    if (!check.valid) problems.push(`audit chain ${chain}: ${check.reason} at event ${check.brokenAt}`);
  }

  const valid = restored.chains.filter((c) => c.check.valid).length;
  const report = [
    `schema: ${restored.migrations} migrations (source ${source.migrations})`,
    `audit events before the restore point: ${restored.auditEventsAtPoint} (source ${source.auditEventsAtPoint})`,
    `audit chains intact: ${valid} of ${restored.chains.length}`,
    ...COUNTED_TABLES.map((t) => `${t}: ${restored.rows[t] ?? 0} restored, ${source.rows[t] ?? 0} in the source now`),
  ];
  return { ok: problems.length === 0, problems, report };
}
