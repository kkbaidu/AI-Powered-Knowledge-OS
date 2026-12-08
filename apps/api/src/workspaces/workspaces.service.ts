import type { Database } from "../db/client.js";
import { lockAsActor } from "../organizations/members.service.js";
import { findMembership } from "../organizations/organizations.repository.js";
import { NotFoundError } from "../types/errors.js";
import {
  insertWorkspace,
  insertWorkspaceMember,
  updateWorkspace,
  type Workspace,
} from "./workspaces.repository.js";
import type { CreateWorkspaceInput, UpdateWorkspaceInput } from "./workspaces.schemas.js";

export type PublicWorkspace = Pick<Workspace, "id" | "name" | "visibility" | "archivedAt" | "createdAt">;

export function toPublicWorkspace(w: Workspace): PublicWorkspace {
  return {
    id: w.id,
    name: w.name,
    visibility: w.visibility,
    archivedAt: w.archivedAt,
    createdAt: w.createdAt,
  };
}

export const workspaceNotFound = () => new NotFoundError("Workspace not found", "WORKSPACE_NOT_FOUND");
export const memberNotFound = () => new NotFoundError("Member not found", "MEMBER_NOT_FOUND");

// The creator becomes a member, so a custom role that may create workspaces but not manage
// them can still open the private workspace it just made. Locking the organization keeps
// the creator's own membership in place until both rows are saved.
export async function createWorkspace(
  db: Database,
  organizationId: string,
  userId: string,
  input: CreateWorkspaceInput,
): Promise<Workspace> {
  return db.transaction(async (tx) => {
    await lockAsActor(tx, organizationId, userId, "workspace.create");
    const workspace = await insertWorkspace(tx, { organizationId, createdBy: userId, ...input });
    await insertWorkspaceMember(tx, { organizationId, workspaceId: workspace.id, userId });
    return workspace;
  });
}

// Archiving something already archived keeps the original date.
export async function changeWorkspace(
  db: Database,
  current: Workspace,
  { archived, ...fields }: UpdateWorkspaceInput,
): Promise<Workspace> {
  const updated = await updateWorkspace(
    db,
    { organizationId: current.organizationId, workspaceId: current.id },
    {
      ...fields,
      ...(archived === undefined ? {} : { archivedAt: archived ? (current.archivedAt ?? new Date()) : null }),
    },
  );
  if (!updated) throw workspaceNotFound(); // deleted since it was looked up
  return updated;
}

export async function addWorkspaceMember(
  db: Database,
  workspace: Workspace,
  actorId: string,
  userId: string,
): Promise<void> {
  const { id: workspaceId, organizationId } = workspace;
  await db.transaction(async (tx) => {
    await lockAsActor(tx, organizationId, actorId, "workspace.manage");
    // The foreign key enforces this too; checking first gives a clear 404 instead of a 500.
    if (!(await findMembership(tx, { organizationId, userId }))) throw memberNotFound();
    await insertWorkspaceMember(tx, { organizationId, workspaceId, userId });
  });
}
