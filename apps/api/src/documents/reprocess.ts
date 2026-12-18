import { recordAudit } from "../audit/audit.js";
import { isOutdated } from "../ingestion/readerVersion.js";
import { logger } from "../logger.js";
import { BusinessRuleError } from "../types/errors.js";
import type { Workspace } from "../workspaces/workspaces.repository.js";
import { findDocument, markForRereading, markOutdatedForRereading, restartFailed, type Document } from "./documents.repository.js";
import { documentNotFound, type DocumentDeps } from "./documents.service.js";

type Deps = Pick<DocumentDeps, "db" | "documentQueue">;

// Not awaited, as for an upload: what to do is saved in the rows, and the worker's sweep
// finds any the queue didn't hear of.
function enqueue({ documentQueue }: Deps, ids: string[]) {
  for (const id of ids) {
    documentQueue.add(id).catch((err: unknown) => logger.error({ err, documentId: id }, "Could not queue document; the sweep will pick it up"));
  }
}

// Every document in the workspace that would come out better (ADR-064). Asking twice does
// nothing more: ones already waiting are left alone.
export async function reprocessOutdated(deps: Deps, workspace: Workspace, actorId: string): Promise<number> {
  const ids = await deps.db.transaction(async (tx) => {
    const marked = await markOutdatedForRereading(tx, workspace.id);
    if (marked.length > 0) {
      await recordAudit(tx, {
        organizationId: workspace.organizationId,
        actorId,
        action: "document.reprocessed",
        target: { type: "workspace", id: workspace.id },
        metadata: { workspaceId: workspace.id, workspace: workspace.name, count: marked.length },
      });
    }
    return marked;
  });
  enqueue(deps, ids);
  return ids.length;
}

// One document: an outdated one, or one whose processing failed, which starts over.
export async function reprocessDocument(deps: Deps, workspace: Workspace, id: string, actorId: string): Promise<Document> {
  const document = await deps.db.transaction(async (tx) => {
    const current = await findDocument(tx, workspace.id, id);
    if (!current) throw documentNotFound();
    const updated =
      current.status === "failed" ? await restartFailed(tx, workspace.id, id) : isOutdated(current) ? await markForRereading(tx, workspace.id, id) : null;
    if (!updated) {
      // Already on its way: what was asked for is happening.
      if (current.reprocessRequestedAt || current.status === "uploaded" || current.status === "processing") return current;
      throw new BusinessRuleError("This document is up to date", "DOCUMENT_UP_TO_DATE");
    }
    await recordAudit(tx, {
      organizationId: workspace.organizationId,
      actorId,
      action: "document.reprocessed",
      target: { type: "document", id },
      metadata: { name: updated.name, workspaceId: workspace.id, workspace: workspace.name, count: 1 },
    });
    return updated;
  });
  enqueue(deps, [id]);
  return document;
}
