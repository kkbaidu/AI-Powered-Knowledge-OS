import { Router, type Request, type Response } from "express";
import { z } from "zod";
import type { Database } from "../../db/client.js";
import { listMembers } from "../../organizations/members.repository.js";
import { changeMemberRole, removeMember, type MemberChange } from "../../organizations/members.service.js";
import { changeMemberRoleBody } from "../../organizations/organizations.schemas.js";
import { NotFoundError } from "../../types/errors.js";
import { getAuth } from "../middleware/requireAuth.js";
import { getMembership } from "../middleware/requireMembership.js";
import { validate, type Validated } from "../middleware/validate.js";

function memberChange(req: Request, res: Response): MemberChange {
  const target = z.uuid().safeParse(req.params.userId);
  if (!target.success) throw new NotFoundError("Member not found", "MEMBER_NOT_FOUND");
  return {
    organizationId: getMembership(res).organizationId,
    actorId: getAuth(res).userId,
    targetId: target.data,
  };
}

// Mounted at /organizations/:organizationId/members, behind requireAuth and
// requireMembership. Permissions for the writes are checked in the service, not by
// requirePermission, because they must be read under the same lock as the change.
export function membersRouter(db: Database): Router {
  const router = Router();

  router.get("/", async (_req, res) => {
    const members = await listMembers(db, getMembership(res).organizationId);
    res.status(200).json({ success: true, data: { members } });
  });

  router.patch("/:userId", validate({ body: changeMemberRoleBody }), async (req, res) => {
    const { body } = res.locals.validated as Validated<{ body: typeof changeMemberRoleBody }>;
    const change = memberChange(req, res);
    await changeMemberRole(db, change, body.role);
    req.log.info({ ...change, role: body.role }, "Member role changed");
    res.status(200).json({ success: true, data: { userId: change.targetId, role: body.role } });
  });

  router.delete("/:userId", async (req, res) => {
    const change = memberChange(req, res);
    await removeMember(db, change);
    req.log.info(change, "Member removed");
    res.status(204).end();
  });

  return router;
}
