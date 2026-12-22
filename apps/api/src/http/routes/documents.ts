import { pipeline } from "node:stream/promises";
import express, { Router, type Request, type Response } from "express";
import { z } from "zod";
import { findDocument, listDocuments, type Document } from "../../documents/documents.repository.js";
import {
  deleteDocument,
  documentNotFound,
  toPublicDocument,
  uploadDocument,
  type DocumentDeps,
} from "../../documents/documents.service.js";
import { isSyncedDocument } from "../../connectors/driveConnections.js";
import { reprocessDocument, reprocessOutdated } from "../../documents/reprocess.js";
import { parseFileName } from "../../documents/fileTypes.js";
import { openDocument } from "../../documents/sources.js";
import type { RateLimiter } from "../../infra/rateLimiter.js";
import { datesRouter } from "./dates.js";
import type { CalendarDeps } from "../../dates/googleSync.js";
import { BusinessRuleError, ValidationError } from "../../types/errors.js";
import { getAuth } from "../middleware/requireAuth.js";
import { requirePermission } from "../middleware/requireMembership.js";
import { getWorkspace } from "../middleware/requireWorkspace.js";

export const MAX_FILE_SIZE = "20mb";

// An archived workspace is a frozen record: what is in it can be read, but nothing is
// added or removed until it is restored.
function refuseIfArchived(res: Response): void {
  if (getWorkspace(res).archivedAt) {
    throw new BusinessRuleError("This workspace is archived", "WORKSPACE_ARCHIVED");
  }
}

function documentId(req: Request): string {
  const id = z.uuid().safeParse(req.params.documentId);
  if (!id.success) throw documentNotFound();
  return id.data;
}

// Mounted at .../workspaces/:workspaceId/documents, behind requireWorkspace.
export function documentsRouter(deps: DocumentDeps & { rateLimiter?: RateLimiter; calendar?: CalendarDeps }): Router {
  const { db, storage } = deps;
  const router = Router();
  router.use(requirePermission("document.read"));

  async function loadDocument(req: Request, workspaceId: string): Promise<Document> {
    const document = await findDocument(db, workspaceId, documentId(req));
    if (!document) throw documentNotFound();
    return document;
  }

  // The request body is the file itself. It is read into memory only after every access
  // check has passed, so nobody without permission can make the server buffer 20 MB.
  router.post(
    "/",
    requirePermission("document.create"),
    (req, res, next) => {
      refuseIfArchived(res);
      res.locals.fileName = parseFileName(req.get("x-file-name"));
      next();
    },
    express.raw({ type: () => true, limit: MAX_FILE_SIZE }),
    async (req, res) => {
      const content: unknown = req.body;
      // Not a Buffer: there was no body, or it was sent as application/json and parsed.
      if (!Buffer.isBuffer(content) || content.length === 0) {
        throw new ValidationError(
          "Send the file as the request body, with Content-Type application/octet-stream",
          undefined,
          "FILE_MISSING",
        );
      }
      const document = await uploadDocument(deps, getWorkspace(res), getAuth(res).userId, {
        name: res.locals.fileName as string,
        content,
      });
      req.log.info({ documentId: document.id, sizeBytes: document.sizeBytes }, "Document uploaded");
      res.status(201).json({ success: true, data: { document: toPublicDocument(document) } });
    },
  );

  // Reads stored files again with the current reading code (ADR-064). Needs the same
  // permission as adding them, since it costs the same work.
  router.post("/reprocess", requirePermission("document.create"), async (req, res) => {
    refuseIfArchived(res);
    const count = await reprocessOutdated(deps, getWorkspace(res), getAuth(res).userId);
    req.log.info({ count }, "Documents to be read again");
    res.status(202).json({ success: true, data: { count } });
  });

  router.post("/:documentId/reprocess", requirePermission("document.create"), async (req, res) => {
    const id = documentId(req);
    refuseIfArchived(res);
    const document = await reprocessDocument(deps, getWorkspace(res), id, getAuth(res).userId);
    res.status(202).json({ success: true, data: { document: toPublicDocument(document) } });
  });

  router.get("/", async (_req, res) => {
    const documents = await listDocuments(db, getWorkspace(res).id);
    res.status(200).json({ success: true, data: { documents: documents.map(toPublicDocument) } });
  });

  router.get("/:documentId", async (req, res) => {
    const document = await loadDocument(req, getWorkspace(res).id);
    res.status(200).json({ success: true, data: { document: toPublicDocument(document) } });
  });

  // Dates read from the document, for the person's calendar (ADR-057).
  router.use(
    "/:documentId/dates",
    datesRouter({ db, ...(deps.rateLimiter ? { rateLimiter: deps.rateLimiter } : {}), ...(deps.calendar ? { calendar: deps.calendar } : {}) }),
  );

  // The document's passages for the viewer, opened from the list (ADR-073). The same answer
  // as a citation's source (ADR-040), with nothing marked. requireWorkspace has already
  // applied the visibility rule, so a private workspace's document is a 404 here too.
  router.get("/:documentId/passages", async (req, res) => {
    const opened = await openDocument(db, getWorkspace(res), documentId(req));
    res.set("Cache-Control", "private, no-store");
    res.status(200).json({ success: true, data: opened });
  });

  router.get("/:documentId/content", async (req, res) => {
    const document = await loadDocument(req, getWorkspace(res).id);
    const file = await storage.get(document.storageKey);
    res.attachment(document.name); // download, never render: uploads are untrusted
    res.set({
      "Content-Type": document.mimeType,
      "Content-Length": String(document.sizeBytes),
      "X-Content-Type-Options": "nosniff", // the browser must not guess another type
      "Cache-Control": "private, no-store",
    });
    await pipeline(file, res);
  });

  router.delete("/:documentId", requirePermission("document.delete"), async (req, res) => {
    const id = documentId(req);
    refuseIfArchived(res);
    // A synced document comes back at the next sync: it is removed in Drive (ADR-043).
    if (await isSyncedDocument(deps.db, id)) {
      throw new BusinessRuleError("This document comes from Google Drive. Remove it there, or disconnect the folder.", "DOCUMENT_SYNCED");
    }
    await deleteDocument(deps, getWorkspace(res).id, id, getAuth(res).userId);
    req.log.info({ documentId: id }, "Document deleted");
    res.status(204).end();
  });

  return router;
}
