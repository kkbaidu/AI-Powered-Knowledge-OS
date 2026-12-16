import { Router, type Request } from "express";
import { z } from "zod";
import {
  listWorkspaceMembers,
  listWorkspaces,
} from "../../workspaces/workspaces.repository.js";
import { createWorkspaceBody, updateWorkspaceBody } from "../../workspaces/workspaces.schemas.js";
import {
  addWorkspaceMember,
  changeWorkspace,
  createWorkspace,
  memberNotFound,
  removeWorkspaceMember,
  toPublicWorkspace,
} from "../../workspaces/workspaces.service.js";
import { getAuth } from "../middleware/requireAuth.js";
import { getMembership, requirePermission } from "../middleware/requireMembership.js";
import { getViewer, getWorkspace, requireWorkspace } from "../middleware/requireWorkspace.js";
import { validate, type Validated } from "../middleware/validate.js";
import { documentsRouter } from "./documents.js";
import { driveRouter, type DriveDeps } from "./drive.js";

function targetUserId(req: Request): string {
  const id = z.uuid().safeParse(req.params.userId);
  if (!id.success) throw memberNotFound();
  return id.data;
}

// Mounted at /organizations/:organizationId/workspaces, behind requireAuth and
// requireMembership.
export function workspacesRouter(deps: DriveDeps): Router {
  const { db } = deps;
  const router = Router();
  const canManage = requirePermission("workspace.manage");
  router.use(requirePermission("workspace.read"));

  router.get("/", async (_req, res) => {
    const workspaces = await listWorkspaces(db, getViewer(res));
    res.status(200).json({ success: true, data: { workspaces: workspaces.map(toPublicWorkspace) } });
  });

  router.post(
    "/",
    requirePermission("workspace.create"),
    validate({ body: createWorkspaceBody }),
    async (_req, res) => {
      const { body } = res.locals.validated as Validated<{ body: typeof createWorkspaceBody }>;
      const workspace = await createWorkspace(db, getMembership(res).organizationId, getAuth(res).userId, body);
      res.status(201).json({ success: true, data: { workspace: toPublicWorkspace(workspace) } });
    },
  );

  router.use("/:workspaceId", requireWorkspace(db));

  router.get("/:workspaceId", (_req, res) => {
    res.status(200).json({ success: true, data: { workspace: toPublicWorkspace(getWorkspace(res)) } });
  });

  router.patch("/:workspaceId", canManage, validate({ body: updateWorkspaceBody }), async (_req, res) => {
    const { body } = res.locals.validated as Validated<{ body: typeof updateWorkspaceBody }>;
    const workspace = await changeWorkspace(db, getWorkspace(res), getAuth(res).userId, body);
    res.status(200).json({ success: true, data: { workspace: toPublicWorkspace(workspace) } });
  });

  router.get("/:workspaceId/members", async (_req, res) => {
    const members = await listWorkspaceMembers(db, getWorkspace(res).id);
    res.status(200).json({ success: true, data: { members } });
  });

  router.put("/:workspaceId/members/:userId", canManage, async (req, res) => {
    const userId = targetUserId(req);
    const workspace = getWorkspace(res);
    await addWorkspaceMember(db, workspace, getAuth(res).userId, userId);
    req.log.info({ workspaceId: workspace.id, userId }, "Workspace member added");
    res.status(204).end();
  });

  router.delete("/:workspaceId/members/:userId", canManage, async (req, res) => {
    const userId = targetUserId(req);
    const workspace = getWorkspace(res);
    await removeWorkspaceMember(db, workspace, getAuth(res).userId, userId);
    req.log.info({ workspaceId: workspace.id, userId }, "Workspace member removed");
    res.status(204).end();
  });

  router.use("/:workspaceId/documents", documentsRouter(deps));
  router.use("/:workspaceId/drive", driveRouter(deps));

  return router;
}
