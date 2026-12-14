import { Router } from "express";
import { listAuditEvents, verifyChain } from "../../audit/audit.js";
import { auditQuery } from "../../audit/audit.schemas.js";
import type { Database } from "../../db/client.js";
import { getMembership, requirePermission } from "../middleware/requireMembership.js";
import { validate, type Validated } from "../middleware/validate.js";

// Mounted at /organizations/:organizationId/audit, behind requireAuth and requireMembership.
// Read-only: there is no route that changes or removes an event (ADR-025).
export function auditRouter(db: Database): Router {
  const router = Router();
  router.use(requirePermission("audit.read"));

  router.get("/", validate({ query: auditQuery }), async (_req, res) => {
    const { query } = res.locals.validated as Validated<{ query: typeof auditQuery }>;
    const events = await listAuditEvents(db, getMembership(res).organizationId, query);
    // The next page starts below the oldest event on this one; none when this page is short.
    const nextBefore = events.length === query.limit ? events.at(-1)!.seq : null;
    res.status(200).json({ success: true, data: { events, nextBefore } });
  });

  // Recomputes the organization's chain: proof that no event was changed or removed from
  // the middle. Reads every event, so it is for an admin's occasional check.
  router.get("/verify", async (_req, res) => {
    const check = await verifyChain(db, getMembership(res).organizationId);
    res.status(200).json({ success: true, data: check });
  });

  return router;
}
