import { Router } from "express";
import type { Config } from "../../config.js";
import type { Database } from "../../db/client.js";
import { createOrganizationBody } from "../../organizations/organizations.schemas.js";
import { createOrganization } from "../../organizations/organizations.service.js";
import { getAuth, requireAuth } from "../middleware/requireAuth.js";
import { validate, type Validated } from "../middleware/validate.js";

export interface OrganizationsRouterDeps {
  db: Database;
  auth: Config["auth"];
}

export function organizationsRouter({ db, auth }: OrganizationsRouterDeps): Router {
  const router = Router();

  // Strict check: this is a rare, lasting write, so one extra indexed read is worth it to
  // refuse a logged-out or suspended user at once. Auth runs before validation, so an
  // anonymous caller learns nothing about the expected body.
  router.post(
    "/",
    requireAuth({ auth, db }, { checkSession: true }),
    validate({ body: createOrganizationBody }),
    async (_req, res) => {
      const { body } = res.locals.validated as Validated<{ body: typeof createOrganizationBody }>;
      const data = await createOrganization(db, getAuth(res).userId, body);
      res.status(201).json({ success: true, data });
    },
  );

  return router;
}
