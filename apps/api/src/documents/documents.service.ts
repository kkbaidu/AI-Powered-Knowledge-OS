import { recordAudit } from "../audit/audit.js";
import { createHash, randomUUID } from "node:crypto";
import type { Database } from "../db/client.js";
import type { DocumentQueue } from "../infra/documentQueue.js";
import type { FileStorage } from "../infra/storage.js";
import { logger } from "../logger.js";
import { BusinessRuleError, NotFoundError } from "../types/errors.js";
import type { Workspace } from "../workspaces/workspaces.repository.js";
import { deleteDocumentRow, insertDocumentIfNew, type Document } from "./documents.repository.js";
import { isOutdated } from "../ingestion/readerVersion.js";
import { detectMimeType } from "./fileTypes.js";

export interface DocumentDeps {
  db: Database;
  storage: FileStorage;
  documentQueue: DocumentQueue;
}

export type PublicDocument = Pick<
  Document,
  "id" | "name" | "mimeType" | "sizeBytes" | "status" | "failureReason" | "origin" | "uploadedBy" | "createdAt"
> & {
  outdated: boolean; // Atlas reads this type of file better now than when it read this one (ADR-064)
  rereading: boolean; // and it's on its way; search uses the current passages meanwhile
  rereadFailed: boolean;
};

export function toPublicDocument(d: Document): PublicDocument {
  return {
    id: d.id,
    name: d.name,
    mimeType: d.mimeType,
    sizeBytes: d.sizeBytes,
    status: d.status,
    failureReason: d.failureReason,
    origin: d.origin, // "agent": an agent's note (ADR-020)
    uploadedBy: d.uploadedBy,
    createdAt: d.createdAt,
    outdated: isOutdated(d),
    rereading: d.reprocessRequestedAt !== null,
    rereadFailed: d.reprocessFailure !== null,
  };
}

export const documentNotFound = () => new NotFoundError("Document not found", "DOCUMENT_NOT_FOUND");

// A leftover file is invisible and harmless, so failing to remove one is logged and never
// turned into an error for the user.
async function removeFile(storage: FileStorage, storageKey: string): Promise<void> {
  try {
    await storage.delete(storageKey);
  } catch (err) {
    logger.error({ err, storageKey }, "Orphaned file left in storage");
  }
}

// File first, then the row. Postgres and S3 cannot share a transaction, so one of them can
// be left behind if we crash in between. A file without a row is wasted space; a row
// without a file would be a document that fails every time someone opens it.
export async function uploadDocument(
  { db, storage, documentQueue }: DocumentDeps,
  workspace: Workspace,
  userId: string,
  file: { name: string; content: Buffer },
  origin: Document["origin"] = "upload",
): Promise<Document> {
  const mimeType = detectMimeType(file.name, file.content);
  const id = randomUUID();
  const { id: workspaceId, organizationId } = workspace;
  // Built only from ids we generated, so a file name can never steer where a file is stored.
  const storageKey = `${organizationId}/${workspaceId}/${id}`;

  await storage.put(storageKey, file.content, mimeType);

  let document: Document | null;
  try {
    document = await db.transaction(async (tx) => {
      const inserted = await insertDocumentIfNew(tx, {
        id,
        organizationId,
        workspaceId,
        name: file.name,
        mimeType,
        sizeBytes: file.content.length,
        checksum: createHash("sha256").update(file.content).digest("hex"),
        storageKey,
        uploadedBy: userId,
        origin,
      });
      if (inserted) {
        await recordAudit(tx, {
          organizationId,
          actorId: userId,
          action: "document.uploaded",
          target: { type: "document", id },
          // origin "agent": an agent saved it, with this person's approval (ADR-018).
          metadata: { name: file.name, workspaceId, workspace: workspace.name, mimeType, sizeBytes: file.content.length, origin },
        });
      }
      return inserted;
    });
  } catch (err) {
    await removeFile(storage, storageKey);
    throw err;
  }
  if (!document) {
    await removeFile(storage, storageKey);
    throw new BusinessRuleError("This file is already in the workspace", "DOCUMENT_ALREADY_EXISTS");
  }

  // Not awaited: the upload has succeeded whether or not Redis is up. If this fails, the
  // worker's sweep finds the row, which still says `uploaded` (see ingestion/sweep.ts).
  documentQueue.add(id).catch((err: unknown) => {
    logger.error({ err, documentId: id }, "Could not queue document; the sweep will pick it up");
  });
  return document;
}

// Row first, for the same reason: the document disappears for users before its file does.
export async function deleteDocument(
  { db, storage }: Pick<DocumentDeps, "db" | "storage">,
  workspaceId: string,
  id: string,
  actorId: string | null,
): Promise<void> {
  const deleted = await db.transaction(async (tx) => {
    const row = await deleteDocumentRow(tx, workspaceId, id);
    if (row) {
      await recordAudit(tx, {
        organizationId: row.organizationId,
        actorId,
        action: "document.deleted",
        target: { type: "document", id },
        metadata: { name: row.name, workspaceId },
      });
    }
    return row;
  });
  if (!deleted) throw documentNotFound();
  await removeFile(storage, deleted.storageKey);
}
