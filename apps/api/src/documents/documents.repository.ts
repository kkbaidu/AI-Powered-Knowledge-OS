import { and, desc, eq } from "drizzle-orm";
import type { DbExecutor } from "../db/client.js";
import { documents } from "../db/schema/index.js";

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
