import { Router } from "express";
import type { Database } from "../../db/client.js";
import { qualityQuery, qualityReport } from "../../feedback/quality.js";
import { getAuth } from "../middleware/requireAuth.js";
import { getMembership, requirePermission } from "../middleware/requireMembership.js";
import { validate, type Validated } from "../middleware/validate.js";

// Mounted at /organizations/:organizationId/quality, behind requireMembership.
// Flagged answers and the questions the documents couldn't answer, never who asked (ADR-042).
export function qualityRouter(db: Database): Router {
  const router = Router();
  router.use(requirePermission("quality.read"));

  router.get("/", validate({ query: qualityQuery }), async (_req, res) => {
    const { query } = res.locals.validated as Validated<{ query: typeof qualityQuery }>;
    const { organizationId, permissions } = getMembership(res);
    const report = await qualityReport(db, { organizationId, permissions, userId: getAuth(res).userId }, query.days);
    res.status(200).json({ success: true, data: report });
  });

  return router;
}
