import { and, asc, eq, exists, or, sql, type SQL } from "drizzle-orm";
import type { DbExecutor } from "../db/client.js";
import { users, workspaceMembers, workspaces } from "../db/schema/index.js";

export type Workspace = typeof workspaces.$inferSelect;

// The caller, as proven by requireAuth and requireMembership.
export interface WorkspaceViewer {
  organizationId: string;
  userId: string;
  permissions: ReadonlySet<string>;
}

// THE rule for which workspaces someone can see, as a SQL condition on `workspaces`. Every
// query that returns workspace content must include it, document search and AI retrieval
// included, so rows the caller may not see are never read in the first place.
export function visibleTo(executor: DbExecutor, viewer: WorkspaceViewer): SQL | undefined {
  const inOrganization = eq(workspaces.organizationId, viewer.organizationId);
  // Managers see private workspaces too, so one can never be left with nobody in charge.
  if (viewer.permissions.has("workspace.manage")) return inOrganization;

  const isWorkspaceMember = exists(
    executor
      .select({ one: sql`1` })
      .from(workspaceMembers)
      .where(
        and(eq(workspaceMembers.workspaceId, workspaces.id), eq(workspaceMembers.userId, viewer.userId)),
      ),
  );
  return and(inOrganization, or(eq(workspaces.visibility, "organization"), isWorkspaceMember));
}

export function listWorkspaces(executor: DbExecutor, viewer: WorkspaceViewer): Promise<Workspace[]> {
  return executor
    .select()
    .from(workspaces)
    .where(visibleTo(executor, viewer))
    .orderBy(asc(workspaces.name), asc(workspaces.id));
}

export async function findVisibleWorkspace(
  executor: DbExecutor,
  viewer: WorkspaceViewer,
  id: string,
): Promise<Workspace | null> {
  const [row] = await executor
    .select()
    .from(workspaces)
    .where(and(eq(workspaces.id, id), visibleTo(executor, viewer)))
    .limit(1);
  return row ?? null;
}

export async function insertWorkspace(
  executor: DbExecutor,
  values: Pick<typeof workspaces.$inferInsert, "organizationId" | "name" | "visibility" | "createdBy">,
): Promise<Workspace> {
  const [row] = await executor.insert(workspaces).values(values).returning();
  if (!row) throw new Error("Workspace insert returned no row");
  return row;
}

interface WorkspaceIds {
  organizationId: string;
  workspaceId: string;
}

export async function updateWorkspace(
  executor: DbExecutor,
  ids: WorkspaceIds,
  values: Partial<Pick<Workspace, "name" | "visibility" | "archivedAt">>,
): Promise<Workspace | null> {
  const [row] = await executor
    .update(workspaces)
    .set(values)
    .where(and(eq(workspaces.id, ids.workspaceId), eq(workspaces.organizationId, ids.organizationId)))
    .returning();
  return row ?? null;
}

export function listWorkspaceMembers(executor: DbExecutor, workspaceId: string) {
  return executor
    .select({ userId: users.id, email: users.email, displayName: users.displayName })
    .from(workspaceMembers)
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .where(eq(workspaceMembers.workspaceId, workspaceId))
    .orderBy(asc(users.email));
}

// Adding someone twice is a no-op.
export async function insertWorkspaceMember(
  executor: DbExecutor,
  values: WorkspaceIds & { userId: string },
): Promise<boolean> {
  const rows = await executor
    .insert(workspaceMembers)
    .values(values)
    .onConflictDoNothing()
    .returning({ userId: workspaceMembers.userId });
  return rows.length > 0; // false: already a member
}

export async function deleteWorkspaceMember(
  executor: DbExecutor,
  workspaceId: string,
  userId: string,
): Promise<boolean> {
  const rows = await executor
    .delete(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)))
    .returning({ userId: workspaceMembers.userId });
  return rows.length > 0;
}
