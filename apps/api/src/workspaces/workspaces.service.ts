import { recordAudit } from "../audit/audit.js";
import type { Database } from "../db/client.js";
import { lockAsActor } from "../organizations/members.service.js";
import { findMembership } from "../organizations/organizations.repository.js";
import { NotFoundError } from "../types/errors.js";
import {
  deleteWorkspaceMember,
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
    await recordAudit(tx, {
      organizationId,
      actorId: userId,
      action: "workspace.created",
      target: { type: "workspace", id: workspace.id },
      metadata: { name: workspace.name, visibility: workspace.visibility },
    });
    return workspace;
  });
}

// Archiving something already archived keeps the original date.
export async function changeWorkspace(
  db: Database,
  current: Workspace,
  actorId: string,
  { archived, ...fields }: UpdateWorkspaceInput,
): Promise<Workspace> {
  const { organizationId, id: workspaceId } = current;
  const updated = await db.transaction(async (tx) => {
    const row = await updateWorkspace(
      tx,
      { organizationId, workspaceId },
      {
        ...fields,
        ...(archived === undefined ? {} : { archivedAt: archived ? (current.archivedAt ?? new Date()) : null }),
      },
    );
    if (!row) return null;
    // Only what actually changed: saving the same name again is not an event.
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    if (row.name !== current.name) changes.name = { from: current.name, to: row.name };
    if (row.visibility !== current.visibility) changes.visibility = { from: current.visibility, to: row.visibility };
    if ((row.archivedAt === null) !== (current.archivedAt === null)) {
      changes.archived = { from: current.archivedAt !== null, to: row.archivedAt !== null };
    }
    if (Object.keys(changes).length > 0) {
      await recordAudit(tx, {
        organizationId,
        actorId,
        action: "workspace.updated",
        target: { type: "workspace", id: workspaceId },
        metadata: { workspace: row.name, ...changes },
      });
    }
    return row;
  });
  if (!updated) throw workspaceNotFound(); // deleted since it was looked up
  return updated;
}

export async function removeWorkspaceMember(
  db: Database,
  workspace: Workspace,
  actorId: string,
  userId: string,
): Promise<void> {
  const { id: workspaceId, organizationId } = workspace;
  await db.transaction(async (tx) => {
    if (!(await deleteWorkspaceMember(tx, workspaceId, userId))) throw memberNotFound();
    await recordAudit(tx, {
      organizationId,
      actorId,
      action: "workspace.member_removed",
      target: { type: "workspace", id: workspaceId },
      metadata: { userId, workspace: workspace.name },
    });
  });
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
    if (await insertWorkspaceMember(tx, { organizationId, workspaceId, userId })) {
      await recordAudit(tx, {
        organizationId,
        actorId,
        action: "workspace.member_added",
        target: { type: "workspace", id: workspaceId },
        metadata: { userId, workspace: workspace.name },
      });
    }
  });
}
