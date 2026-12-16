import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import type { Database, DbExecutor } from "../db/client.js";
import { agentRuns, agents, agentTriggers } from "../db/schema/index.js";
import type { AgentRun } from "./agents.repository.js";

export type AgentTrigger = typeof agentTriggers.$inferSelect;

// The task a triggered run is given. The agent's own instructions say what to do with it.
export function triggerInput(documentName: string, documentId: string): string {
  return `A new document is ready in your workspace: "${documentName}" (document id ${documentId}). Do your task for this document.`;
}

/* ───────────── triggers ───────────── */

// Turning a trigger on makes the caller the person it runs as, replacing whoever it was.
export async function setTrigger(executor: DbExecutor, values: { agentId: string; organizationId: string; userId: string }) {
  const [row] = await executor
    .insert(agentTriggers)
    .values(values)
    .onConflictDoUpdate({ target: agentTriggers.agentId, set: { userId: values.userId, createdAt: new Date() } })
    .returning();
  return row!;
}

export async function removeTrigger(executor: DbExecutor, agentId: string): Promise<boolean> {
  const rows = await executor
    .delete(agentTriggers)
    .where(eq(agentTriggers.agentId, agentId))
    .returning({ agentId: agentTriggers.agentId });
  return rows.length > 0; // false: it was already off
}

export async function triggersFor(executor: DbExecutor, agentIds: string[]): Promise<Map<string, AgentTrigger>> {
  if (agentIds.length === 0) return new Map();
  const rows = await executor.select().from(agentTriggers).where(inArray(agentTriggers.agentId, agentIds));
  return new Map(rows.map((t) => [t.agentId, t]));
}

/* ───────────── triggered runs ───────────── */

// Called in the transaction that marks a document ready, so the runs exist exactly when the
// document does: a crash before the queue hears of them loses nothing, because the sweep
// finds queued runs (the outbox pattern; Postgres and Redis cannot share a transaction).
// Documents written by agents start nothing. Once per agent and document, even if the
// document is processed again later.
export async function queueTriggeredRuns(
  executor: DbExecutor,
  document: { id: string; name: string; workspaceId: string; origin: "upload" | "agent" | "google_drive" },
): Promise<string[]> {
  if (document.origin !== "upload") return [];
  const rows = await executor.execute<{ id: string }>(sql`
    insert into ${agentRuns} (agent_id, organization_id, user_id, input, status, document_id)
    select ${agentTriggers.agentId}, ${agentTriggers.organizationId}, ${agentTriggers.userId},
           ${triggerInput(document.name, document.id)}, 'queued', ${document.id}::uuid
    from ${agentTriggers}
    join ${agents} on ${agents.id} = ${agentTriggers.agentId}
    where ${agents.workspaceId} = ${document.workspaceId}::uuid
    on conflict (agent_id, document_id) where document_id is not null do nothing
    returning id`);
  return rows.rows.map((r) => r.id);
}

// The worker takes a queued run. Atomic, like claimPausedRun: if the queue delivers a job
// twice, only one delivery runs it.
export async function claimQueuedRun(executor: DbExecutor, runId: string, model: string): Promise<AgentRun | null> {
  const [row] = await executor
    .update(agentRuns)
    .set({ status: "running", model, startedAt: new Date() })
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.status, "queued")))
    .returning();
  return row ?? null;
}

// For the sweep: queued runs the queue may never have heard of.
export async function findQueuedRuns(db: Database, queuedBefore: Date, limit: number): Promise<string[]> {
  const rows = await db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.status, "queued"), lt(agentRuns.startedAt, queuedBefore)))
    .orderBy(asc(agentRuns.startedAt))
    .limit(limit);
  return rows.map((r) => r.id);
}

// A run that cannot start (the person lost access, the agent changed): closed with a reason.
export async function failQueuedRun(executor: DbExecutor, runId: string, error: string): Promise<void> {
  await executor
    .update(agentRuns)
    .set({ status: "failed", error, finishedAt: new Date() })
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.status, "running")));
}
