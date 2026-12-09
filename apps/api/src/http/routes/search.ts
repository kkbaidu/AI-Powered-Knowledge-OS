import { Router } from "express";
import type { RateLimiter } from "../../infra/rateLimiter.js";
import { searchBody } from "../../search/search.schemas.js";
import { search, type SearchDeps } from "../../search/search.service.js";
import { getAuth } from "../middleware/requireAuth.js";
import { getMembership, requirePermission } from "../middleware/requireMembership.js";
import { rateLimit, type RateLimitRuleSpec } from "../middleware/rateLimit.js";
import { validate, type Validated } from "../middleware/validate.js";

// Every search can cost an embedding call, which has a price and a quota.
export const SEARCH_RATE_LIMIT: RateLimitRuleSpec = {
  name: "search",
  limit: 30,
  windowSeconds: 60,
  key: (_req, res) => getAuth(res).userId,
};

// Mounted at /organizations/:organizationId/search, behind requireMembership.
export function searchRouter(deps: SearchDeps & { rateLimiter: RateLimiter }): Router {
  const router = Router();

  router.post(
    "/",
    requirePermission("document.read"),
    rateLimit(deps.rateLimiter, [SEARCH_RATE_LIMIT]),
    validate({ body: searchBody }),
    async (_req, res) => {
      const { body } = res.locals.validated as Validated<{ body: typeof searchBody }>;
      const { organizationId, permissions } = getMembership(res);
      const viewer = { organizationId, permissions, userId: getAuth(res).userId };
      const data = await search(deps, { viewer, workspaceId: body.workspaceId }, body);
      res.status(200).json({ success: true, data });
    },
  );
  return router;
}
