import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import type { Database } from "../../db/client.js";
import { InternalError } from "../../types/errors.js";
import { findVisibleWorkspace, type Workspace, type WorkspaceViewer } from "../../workspaces/workspaces.repository.js";
import { workspaceNotFound } from "../../workspaces/workspaces.service.js";
import { getAuth } from "./requireAuth.js";
import { getMembership } from "./requireMembership.js";

export function getViewer(res: Response): WorkspaceViewer {
  const { organizationId, permissions } = getMembership(res);
  return { organizationId, permissions, userId: getAuth(res).userId };
}

// Handlers take the workspace from here, never from req.params (see getMembership).
export function getWorkspace(res: Response): Workspace {
  const workspace = res.locals.workspace as Workspace | undefined;
  if (!workspace) {
    throw new InternalError(new Error("getWorkspace called on a route without requireWorkspace"));
  }
  return workspace;
}

// Mount after requireMembership on every /workspaces/:workspaceId route. A workspace the
// caller may not see gets the same 404 as one that does not exist.
export function requireWorkspace(db: Database) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const id = z.uuid().safeParse(req.params.workspaceId);
    const workspace = id.success ? await findVisibleWorkspace(db, getViewer(res), id.data) : null;
    if (!workspace) throw workspaceNotFound();
    res.locals.workspace = workspace;
    next();
  };
}
