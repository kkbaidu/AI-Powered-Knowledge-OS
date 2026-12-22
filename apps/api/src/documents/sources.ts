import { and, asc, eq, isNull } from "drizzle-orm";
import type { DbExecutor } from "../db/client.js";
import { documentChunks, documents, workspaces } from "../db/schema/index.js";
import { BusinessRuleError, NotFoundError } from "../types/errors.js";
import { visibleTo, type WorkspaceViewer } from "../workspaces/workspaces.repository.js";

// A cited passage, opened in its document (ADR-040): the document, and every passage of it
// in order, so the viewer can show the cited one in place. Found by chunk id, because that
// is what a citation holds, whichever workspace it came from.
export interface OpenedSource {
  chunkId: string | null; // the cited passage; null when the document is opened from its workspace, at its start
  citedIds: string[]; // every passage to mark: more than one when the document was read again since; none from the workspace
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
      replacedAt: documentChunks.replacedAt,
    })
    .from(documentChunks)
    .innerJoin(documents, eq(documents.id, documentChunks.documentId))
    .innerJoin(workspaces, and(eq(workspaces.id, documentChunks.workspaceId), visibleTo(executor, viewer)))
    .where(eq(documentChunks.id, chunkId));
  if (!found) throw new NotFoundError("This source was deleted, or you can't see it", "SOURCE_NOT_FOUND");

  const passages = await currentPassagesOf(executor, found.documentId);
  // The document was read again after the answer (ADR-064). Its text is the same, cut in other
  // places, so the viewer marks the passages that hold what was cited now.
  let shown = chunkId;
  let citedIds = [chunkId];
  if (found.replacedAt) {
    const [cited] = await executor.select(passageColumns).from(documentChunks).where(eq(documentChunks.id, chunkId));
    const now = cited && currentPassages(cited, passages);
    if (now) {
      shown = now.closest.id;
      citedIds = now.all.map((p) => p.id);
    } else if (cited) passages.splice(0, passages.length, cited);
  }

  return {
    chunkId: shown,
    citedIds,
    document: {
      id: found.documentId,
      name: found.name,
      mimeType: found.mimeType,
      workspace: { id: found.workspaceId, name: found.workspaceName },
    },
    passages,
  };
}

const passageColumns = {
  id: documentChunks.id,
  position: documentChunks.position,
  section: documentChunks.section,
  page: documentChunks.page,
  content: documentChunks.content,
};

// The document's passages as it is read now, in order. Ones replaced by a newer reading
// (ADR-064) are left out.
function currentPassagesOf(executor: DbExecutor, documentId: string) {
  return executor
    .select(passageColumns)
    .from(documentChunks)
    .where(and(eq(documentChunks.documentId, documentId), isNull(documentChunks.replacedAt)))
    .orderBy(asc(documentChunks.position));
}

// A document opened from its workspace's list (ADR-073), to check it's the right file: the
// same answer as for a citation, at the start and with nothing marked. The caller has already
// found the workspace with the visibility rule (requireWorkspace), so a document in a
// workspace the person can't see never gets here; one in another workspace is "not found".
export async function openDocument(executor: DbExecutor, workspace: { id: string; name: string }, documentId: string): Promise<OpenedSource> {
  const [found] = await executor
    .select({ id: documents.id, name: documents.name, mimeType: documents.mimeType, status: documents.status })
    .from(documents)
    .where(and(eq(documents.id, documentId), eq(documents.workspaceId, workspace.id)));
  if (!found) throw new NotFoundError("Document not found", "DOCUMENT_NOT_FOUND");
  // Until it's read there is nothing to show but the file, which Download already gives.
  if (found.status !== "ready") throw new BusinessRuleError("This document can be opened once Atlas has read it", "DOCUMENT_NOT_READY");

  return {
    chunkId: null,
    citedIds: [],
    document: { id: found.id, name: found.name, mimeType: found.mimeType, workspace: { id: workspace.id, name: workspace.name } },
    passages: await currentPassagesOf(executor, found.id),
  };
}

const wordsOf = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

// Where a replaced passage's text is now: the passage that shares most of its words, then
// those beside it that were nearly all part of it too. Empty when none is much like it, such
// as when a scan was read quite differently: then the cited passage is shown by itself.
export function currentPassages<P extends { content: string }>(cited: { content: string }, passages: P[]): { closest: P; all: P[] } | null {
  const words = wordsOf(cited.content);
  const compared = passages.map((passage) => {
    const own = wordsOf(passage.content);
    const shared = [...own].filter((word) => words.has(word)).length;
    return { within: own.size > 0 ? shared / own.size : 0, likeness: shared / Math.sqrt(words.size * own.size || 1) };
  });
  let best = -1;
  compared.forEach((c, i) => {
    if (c.likeness > (compared[best]?.likeness ?? 0.3)) best = i;
  });
  if (best < 0) return null;
  const partOfIt = (i: number) => (compared[i]?.within ?? 0) >= 0.9;
  let from = best;
  let to = best;
  while (partOfIt(from - 1)) from--;
  while (partOfIt(to + 1)) to++;
  return { closest: passages[best]!, all: passages.slice(from, to + 1) };
}
