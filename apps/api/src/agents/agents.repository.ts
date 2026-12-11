import { and, asc, desc, eq, exists, isNull, or, sql, type SQL } from "drizzle-orm";
import type { Database, DbExecutor } from "../db/client.js";
import { agentRunCitations, agentRuns, agentRunSteps, agents, documentChunks, documents, workspaces } from "../db/schema/index.js";
import { visibleTo, type WorkspaceViewer } from "../workspaces/workspaces.repository.js";

export type Agent = typeof agents.$inferSelect;
export type AgentRun = typeof agentRuns.$inferSelect;
export type AgentRunStep = typeof agentRunSteps.$inferSelect;

/* ───────────── agents ───────────── */

// An agent scoped to a workspace exists, for someone who cannot see that workspace, as
// little as the workspace does: not listed, not found, not runnable.
function visibleAgent(executor: DbExecutor, viewer: WorkspaceViewer): SQL {
  const workspaceVisible = exists(
    executor
      .select({ one: sql`1` })
      .from(workspaces)
      .where(and(eq(workspaces.id, agents.workspaceId), visibleTo(executor, viewer))),
  );
  return and(eq(agents.organizationId, viewer.organizationId), or(isNull(agents.workspaceId), workspaceVisible))!;
}

export async function insertAgent(executor: DbExecutor, values: typeof agents.$inferInsert): Promise<Agent> {
  const [row] = await executor.insert(agents).values(values).returning();
  return row!;
}

export function listAgents(executor: DbExecutor, viewer: WorkspaceViewer): Promise<Agent[]> {
  return executor.select().from(agents).where(visibleAgent(executor, viewer)).orderBy(asc(agents.name), asc(agents.id)).limit(200);
}

export async function findAgent(executor: DbExecutor, viewer: WorkspaceViewer, id: string): Promise<Agent | null> {
  const [row] = await executor
    .select()
    .from(agents)
    .where(and(eq(agents.id, id), visibleAgent(executor, viewer)))
    .limit(1);
  return row ?? null;
}

export async function updateAgent(
  executor: DbExecutor,
  id: string,
  values: Partial<Pick<Agent, "name" | "description" | "instructions" | "workspaceId" | "tools">>,
): Promise<Agent | null> {
  const [row] = await executor
    .update(agents)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(agents.id, id))
    .returning();
  return row ?? null;
}

export async function deleteAgent(executor: DbExecutor, id: string): Promise<void> {
  await executor.delete(agents).where(eq(agents.id, id));
}

/* ───────────── runs ───────────── */

export async function insertRun(
  executor: DbExecutor,
  values: Pick<AgentRun, "agentId" | "organizationId" | "userId" | "input" | "model">,
): Promise<AgentRun> {
  const [row] = await executor.insert(agentRuns).values(values).returning();
  return row!;
}

// Written as the run goes, so a run that crashes halfway still shows what it did.
export async function insertStep(
  executor: DbExecutor,
  values: Omit<typeof agentRunSteps.$inferInsert, "id" | "createdAt">,
): Promise<AgentRunStep> {
  const [row] = await executor.insert(agentRunSteps).values(values).returning();
  return row!;
}

export async function finishRun(
  db: Database,
  runId: string,
  values: Pick<AgentRun, "status" | "output" | "error" | "inputTokens" | "outputTokens">,
  cited: { number: number; chunkId: string }[],
): Promise<AgentRun> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(agentRuns)
      // state goes: it holds passage text, which must not outlive the run's need for it
      .set({ ...values, state: null, finishedAt: new Date() })
      .where(eq(agentRuns.id, runId))
      .returning();
    if (cited.length > 0) await tx.insert(agentRunCitations).values(cited.map((c) => ({ ...c, runId })));
    return row!;
  });
}

export async function pauseRun(executor: DbExecutor, runId: string, state: { usage: { inputTokens: number; outputTokens: number } }) {
  const [row] = await executor
    .update(agentRuns)
    .set({ status: "awaiting_approval", state, ...state.usage })
    .where(eq(agentRuns.id, runId))
    .returning();
  return row!;
}

// Takes a paused run to carry it on. Atomic: of two clicks on "approve", or two tabs, one
// gets the run and the other gets nothing, so the action can never run twice.
export async function claimPausedRun(executor: DbExecutor, viewer: WorkspaceViewer, agentId: string, runId: string): Promise<AgentRun | null> {
  const [row] = await executor
    .update(agentRuns)
    .set({ status: "running" })
    .where(and(isOwnRun(viewer), eq(agentRuns.agentId, agentId), eq(agentRuns.id, runId), eq(agentRuns.status, "awaiting_approval")))
    .returning();
  return row ?? null;
}

export async function decideStep(
  executor: DbExecutor,
  values: { runId: string; position: number; approval: "approved" | "rejected" | "expired"; decidedBy: string } & Partial<
    Pick<AgentRunStep, "result" | "error" | "durationMs">
  >,
): Promise<void> {
  const { runId, position, ...rest } = values;
  await executor
    .update(agentRunSteps)
    .set({ ...rest, decidedAt: new Date() })
    .where(and(eq(agentRunSteps.runId, runId), eq(agentRunSteps.position, position), eq(agentRunSteps.approval, "pending")));
}

// Only the person's own runs: a task and its answer can be as private as a conversation.
const isOwnRun = (viewer: WorkspaceViewer) =>
  and(eq(agentRuns.organizationId, viewer.organizationId), eq(agentRuns.userId, viewer.userId));

export function listRuns(executor: DbExecutor, viewer: WorkspaceViewer, agentId: string): Promise<AgentRun[]> {
  return executor
    .select()
    .from(agentRuns)
    .where(and(isOwnRun(viewer), eq(agentRuns.agentId, agentId)))
    .orderBy(desc(agentRuns.startedAt), desc(agentRuns.id))
    .limit(100);
}

export async function findRun(executor: DbExecutor, viewer: WorkspaceViewer, agentId: string, runId: string): Promise<AgentRun | null> {
  const [row] = await executor
    .select()
    .from(agentRuns)
    .where(and(isOwnRun(viewer), eq(agentRuns.agentId, agentId), eq(agentRuns.id, runId)))
    .limit(1);
  return row ?? null;
}

export function listSteps(executor: DbExecutor, runId: string): Promise<AgentRunStep[]> {
  return executor.select().from(agentRunSteps).where(eq(agentRunSteps.runId, runId)).orderBy(asc(agentRunSteps.position));
}

// As for chat citations: a source shows only if the person can see it now.
export function runCitations(executor: DbExecutor, viewer: WorkspaceViewer, runId: string) {
  const visible = (column: SQL) => sql`case when ${workspaces.id} is null then null else ${column} end`;
  return executor
    .select({
      number: agentRunCitations.number,
      chunkId: sql<string | null>`${visible(sql`${documentChunks.id}`)}`,
      text: sql<string | null>`${visible(sql`${documentChunks.content}`)}`,
      section: sql<string | null>`${visible(sql`${documentChunks.section}`)}`,
      page: sql<number | null>`${visible(sql`${documentChunks.page}`)}`,
      documentId: sql<string | null>`${visible(sql`${documents.id}`)}`,
      documentName: sql<string | null>`${visible(sql`${documents.name}`)}`,
    })
    .from(agentRunCitations)
    .leftJoin(documentChunks, eq(documentChunks.id, agentRunCitations.chunkId))
    .leftJoin(documents, eq(documents.id, documentChunks.documentId))
    .leftJoin(workspaces, and(eq(workspaces.id, documentChunks.workspaceId), visibleTo(executor, viewer)))
    .where(eq(agentRunCitations.runId, runId))
    .orderBy(asc(agentRunCitations.number));
}
