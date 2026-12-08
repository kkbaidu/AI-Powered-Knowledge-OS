import { and, asc, eq } from "drizzle-orm";
import type { DbExecutor } from "../db/client.js";
import {
  organizationMembers,
  organizations,
  permissions,
  rolePermissions,
  roles,
} from "../db/schema/index.js";

export type Organization = typeof organizations.$inferSelect;
export type NewOrganization = Pick<typeof organizations.$inferInsert, "name" | "slug" | "ownerId">;

// Returns null when the slug is taken. The unique index decides, not a SELECT beforehand,
// so two simultaneous requests for one slug cannot both succeed.
export async function insertOrganizationIfSlugFree(
  executor: DbExecutor,
  values: NewOrganization,
): Promise<Organization | null> {
  const [row] = await executor
    .insert(organizations)
    .values(values)
    .onConflictDoNothing({ target: organizations.slug })
    .returning();
  return row ?? null;
}

export async function findRoleIdByName(
  executor: DbExecutor,
  organizationId: string,
  name: string,
): Promise<string | null> {
  const [row] = await executor
    .select({ id: roles.id })
    .from(roles)
    .where(and(eq(roles.organizationId, organizationId), eq(roles.name, name)))
    .limit(1);
  return row?.id ?? null;
}

export async function insertMember(
  executor: DbExecutor,
  values: { organizationId: string; userId: string; roleId: string },
): Promise<void> {
  await executor.insert(organizationMembers).values(values);
}

export interface Membership {
  organizationId: string;
  status: (typeof organizationMembers.$inferSelect)["status"];
  role: string;
  permissions: string[];
}

// One query, one row per permission (17 at most). LEFT JOINs, so a role that grants
// nothing still counts as a membership.
export async function findMembership(
  executor: DbExecutor,
  ids: { organizationId: string; userId: string },
): Promise<Membership | null> {
  const rows = await executor
    .select({
      organizationId: organizationMembers.organizationId,
      status: organizationMembers.status,
      role: roles.name,
      permission: permissions.name,
    })
    .from(organizationMembers)
    .innerJoin(roles, eq(roles.id, organizationMembers.roleId))
    .leftJoin(rolePermissions, eq(rolePermissions.roleId, roles.id))
    .leftJoin(permissions, eq(permissions.id, rolePermissions.permissionId))
    .where(
      and(
        eq(organizationMembers.organizationId, ids.organizationId),
        eq(organizationMembers.userId, ids.userId),
      ),
    )
    .orderBy(asc(permissions.name));

  const [first] = rows;
  if (!first) return null;
  return {
    organizationId: first.organizationId,
    status: first.status,
    role: first.role,
    permissions: rows.flatMap((r) => (r.permission ? [r.permission] : [])),
  };
}

// Starts from the caller's memberships, so other tenants' rows are never candidates.
export function listOrganizationsForUser(executor: DbExecutor, userId: string) {
  return executor
    .select({
      id: organizations.id,
      name: organizations.name,
      slug: organizations.slug,
      createdAt: organizations.createdAt,
      role: roles.name,
    })
    .from(organizationMembers)
    .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
    .innerJoin(roles, eq(roles.id, organizationMembers.roleId))
    .where(and(eq(organizationMembers.userId, userId), eq(organizationMembers.status, "active")))
    .orderBy(asc(organizations.name), asc(organizations.id));
}

export async function findOrganizationById(
  executor: DbExecutor,
  id: string,
): Promise<Organization | null> {
  const [row] = await executor.select().from(organizations).where(eq(organizations.id, id)).limit(1);
  return row ?? null;
}

export async function updateOrganizationName(
  executor: DbExecutor,
  id: string,
  name: string,
): Promise<Organization | null> {
  const [row] = await executor
    .update(organizations)
    .set({ name })
    .where(eq(organizations.id, id))
    .returning();
  return row ?? null;
}
