import { and, desc, eq, isNull, lt, or } from "drizzle-orm";
import type { DbExecutor } from "../db/client.js";
import { documents } from "../db/schema/index.js";
import { improvedTypes } from "../ingestion/readerVersion.js";

export type Document = typeof documents.$inferSelect;

// Every function takes a workspaceId, and callers pass the one requireWorkspace has
// already proven the user can see.

// Returns null when the workspace already has a file with this content.
export async function insertDocumentIfNew(
  executor: DbExecutor,
  values: typeof documents.$inferInsert,
): Promise<Document | null> {
  const [row] = await executor
    .insert(documents)
    .values(values)
    .onConflictDoNothing({ target: [documents.workspaceId, documents.checksum] })
    .returning();
  return row ?? null;
}

export function listDocuments(executor: DbExecutor, workspaceId: string): Promise<Document[]> {
  return executor
    .select()
    .from(documents)
    .where(eq(documents.workspaceId, workspaceId))
    .orderBy(desc(documents.createdAt), desc(documents.id));
}

const documentIs = (workspaceId: string, id: string) =>
  and(eq(documents.id, id), eq(documents.workspaceId, workspaceId));

export async function findDocument(
  executor: DbExecutor,
  workspaceId: string,
  id: string,
): Promise<Document | null> {
  const [row] = await executor.select().from(documents).where(documentIs(workspaceId, id)).limit(1);
  return row ?? null;
}

export async function deleteDocumentRow(
  executor: DbExecutor,
  workspaceId: string,
  id: string,
): Promise<Document | null> {
  const [row] = await executor.delete(documents).where(documentIs(workspaceId, id)).returning();
  return row ?? null;
}

/* ───────────── reading again (ADR-064) ───────────── */

const readAgain = () => ({ reprocessRequestedAt: new Date(), reprocessAttempts: 0, reprocessFailure: null });
const canReadAgain = () => and(eq(documents.status, "ready"), isNull(documents.reprocessRequestedAt));

export async function markOutdatedForRereading(executor: DbExecutor, workspaceId: string): Promise<string[]> {
  const outdated = or(...improvedTypes.map(([type, version]) => and(eq(documents.mimeType, type), lt(documents.readerVersion, version))));
  const rows = await executor
    .update(documents)
    .set(readAgain())
    .where(and(eq(documents.workspaceId, workspaceId), canReadAgain(), outdated))
    .returning({ id: documents.id });
  return rows.map((r) => r.id);
}

export async function markForRereading(executor: DbExecutor, workspaceId: string, id: string): Promise<Document | null> {
  const [row] = await executor.update(documents).set(readAgain()).where(and(documentIs(workspaceId, id), canReadAgain())).returning();
  return row ?? null;
}

// It has no passages, so it starts over as if just uploaded.
export async function restartFailed(executor: DbExecutor, workspaceId: string, id: string): Promise<Document | null> {
  const [row] = await executor
    .update(documents)
    .set({ status: "uploaded", failureReason: null, processingAttempts: 0 })
    .where(and(documentIs(workspaceId, id), eq(documents.status, "failed")))
    .returning();
  return row ?? null;
}
