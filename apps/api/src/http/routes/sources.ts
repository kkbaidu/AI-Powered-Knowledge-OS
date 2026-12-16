import { Router } from "express";
import { z } from "zod";
import type { Database } from "../../db/client.js";
import { openSource } from "../../documents/sources.js";
import { NotFoundError } from "../../types/errors.js";
import { getAuth } from "../middleware/requireAuth.js";
import { getMembership, requirePermission } from "../middleware/requireMembership.js";

// Mounted at /organizations/:organizationId/sources, behind requireMembership. Opens a
// cited passage in its document (ADR-040).
export function sourcesRouter(db: Database): Router {
  const router = Router();
  router.use(requirePermission("document.read"));

  router.get("/:chunkId", async (req, res) => {
    const chunkId = z.uuid().safeParse(req.params.chunkId);
    if (!chunkId.success) throw new NotFoundError("This source was deleted, or you can't see it", "SOURCE_NOT_FOUND");
    const { organizationId, permissions } = getMembership(res);
    const viewer = { organizationId, permissions, userId: getAuth(res).userId };
    const source = await openSource(db, viewer, chunkId.data);
    res.set("Cache-Control", "private, no-store");
    res.status(200).json({ success: true, data: source });
  });
  return router;
}
