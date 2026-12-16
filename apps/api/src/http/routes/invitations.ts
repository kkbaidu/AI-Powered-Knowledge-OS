import { recordAudit } from "../../audit/audit.js";
import { Router } from "express";
import { z } from "zod";
import type { Config } from "../../config.js";
import type { Database } from "../../db/client.js";
import { deleteInvitation, listPendingInvitations } from "../../organizations/invitations.repository.js";
import { acceptInvitationBody, createInvitationBody } from "../../organizations/invitations.schemas.js";
import { acceptInvitation, createInvitation, previewInvitation } from "../../organizations/invitations.service.js";
import { NotFoundError } from "../../types/errors.js";
import { getAuth, requireAuth } from "../middleware/requireAuth.js";
import { getMembership, requirePermission } from "../middleware/requireMembership.js";
import { validate, type Validated } from "../middleware/validate.js";

// Mounted at /organizations/:organizationId/invitations, behind requireAuth and
// requireMembership.
export function invitationsRouter(db: Database, appUrl: string): Router {
  const router = Router();
  router.use(requirePermission("member.invite"));

  router.post("/", validate({ body: createInvitationBody }), async (req, res) => {
    const { body } = res.locals.validated as Validated<{ body: typeof createInvitationBody }>;
    const { organizationId } = getMembership(res);
    const data = await createInvitation(db, organizationId, getAuth(res).userId, body, appUrl);
    req.log.info({ organizationId, invitationId: data.invitation.id, role: body.role }, "Invitation created");
    res.set("Cache-Control", "no-store"); // the body carries a secret
    res.status(201).json({ success: true, data });
  });

  router.get("/", async (_req, res) => {
    const invitations = await listPendingInvitations(db, getMembership(res).organizationId, new Date());
    res.status(200).json({ success: true, data: { invitations } });
  });

  router.delete("/:invitationId", async (req, res) => {
    const id = z.uuid().safeParse(req.params.invitationId);
    const { organizationId } = getMembership(res);
    const revoked =
      id.success &&
      (await db.transaction(async (tx) => {
        const invitation = await deleteInvitation(tx, organizationId, id.data);
        if (invitation) {
          await recordAudit(tx, {
            organizationId,
            actorId: getAuth(res).userId,
            action: "invitation.revoked",
            target: { type: "invitation", id: id.data },
            metadata: { email: invitation.email },
          });
        }
        return invitation !== null;
      }));
    if (!revoked) {
      throw new NotFoundError("Invitation not found", "INVITATION_NOT_FOUND");
    }
    req.log.info({ organizationId, invitationId: id.data }, "Invitation revoked");
    res.status(204).end();
  });

  return router;
}

// Mounted at /invitations: the person accepting is not a member yet, so there is no
// organization in the URL. The token is in the body, because URLs end up in logs.
export function acceptInvitationRouter({ db, auth }: { db: Database; auth: Config["auth"] }): Router {
  const router = Router();

  // No sign-in: the page shows this before the person has an account.
  router.post("/lookup", validate({ body: acceptInvitationBody }), async (_req, res) => {
    const { body } = res.locals.validated as Validated<{ body: typeof acceptInvitationBody }>;
    res.set("Cache-Control", "no-store");
    res.status(200).json({ success: true, data: { invitation: await previewInvitation(db, body.token) } });
  });

  router.post(
    "/accept",
    requireAuth({ auth, db }, { checkSession: true }),
    validate({ body: acceptInvitationBody }),
    async (req, res) => {
      const { body } = res.locals.validated as Validated<{ body: typeof acceptInvitationBody }>;
      const data = await acceptInvitation(db, getAuth(res).userId, body.token);
      req.log.info({ organizationId: data.organization.id, userId: getAuth(res).userId }, "Invitation accepted");
      res.status(200).json({ success: true, data });
    },
  );

  return router;
}
