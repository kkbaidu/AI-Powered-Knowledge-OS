import { and, asc, eq } from "drizzle-orm";
import type { DbExecutor } from "../db/client.js";
import { documentChunks, documents, workspaces } from "../db/schema/index.js";
import { NotFoundError } from "../types/errors.js";
import { visibleTo, type WorkspaceViewer } from "../workspaces/workspaces.repository.js";

// A cited passage, opened in its document (ADR-040): the document, and every passage of it
// in order, so the viewer can show the cited one in place. Found by chunk id, because that
// is what a citation holds, whichever workspace it came from.
export interface OpenedSource {
  chunkId: string;
  document: { id: string; name: string; mimeType: string; workspace: { id: string; name: string } };
  passages: { id: string; position: number; section: string | null; page: number | null; content: string }[];
}

export async function openSource(executor: DbExecutor, viewer: WorkspaceViewer, chunkId: string): Promise<OpenedSource> {
  // The visibility rule is in the join, as for citations: a chunk in a workspace the
  // person can't see is "not found", the same answer as one that never existed.
  const [found] = await executor
    .select({
      documentId: documents.id,
      name: documents.name,
      mimeType: documents.mimeType,
      workspaceId: workspaces.id,
      workspaceName: workspaces.name,
    })
    .from(documentChunks)
    .innerJoin(documents, eq(documents.id, documentChunks.documentId))
    .innerJoin(workspaces, and(eq(workspaces.id, documentChunks.workspaceId), visibleTo(executor, viewer)))
    .where(eq(documentChunks.id, chunkId));
  if (!found) throw new NotFoundError("This source was deleted, or you can't see it", "SOURCE_NOT_FOUND");

  const passages = await executor
    .select({
      id: documentChunks.id,
      position: documentChunks.position,
      section: documentChunks.section,
      page: documentChunks.page,
      content: documentChunks.content,
    })
    .from(documentChunks)
    .where(eq(documentChunks.documentId, found.documentId))
    .orderBy(asc(documentChunks.position));

  return {
    chunkId,
    document: {
      id: found.documentId,
      name: found.name,
      mimeType: found.mimeType,
      workspace: { id: found.workspaceId, name: found.workspaceName },
    },
    passages,
  };
}
