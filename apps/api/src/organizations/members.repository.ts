import { and, asc, eq, sql, type SQL } from "drizzle-orm";
import type { DbExecutor, Transaction } from "../db/client.js";
import {
  organizationMembers,
  organizations,
  permissions,
  rolePermissions,
  roles,
  users,
} from "../db/schema/index.js";

export interface MemberIds {
  organizationId: string;
  userId: string;
}

const memberIs = (ids: MemberIds) =>
  and(
    eq(organizationMembers.organizationId, ids.organizationId),
    eq(organizationMembers.userId, ids.userId),
  );

export function listMembers(executor: DbExecutor, organizationId: string) {
  return executor
    .select({
      userId: users.id,
      email: users.email,
      displayName: users.displayName,
      role: roles.name,
      status: organizationMembers.status,
      joinedAt: organizationMembers.joinedAt,
      // The one accountable person (owner_id), not just anyone with the Owner role.
      owner: sql<boolean>`${organizations.ownerId} = ${users.id}`,
    })
    .from(organizationMembers)
    .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
    .innerJoin(users, eq(users.id, organizationMembers.userId))
    .innerJoin(roles, eq(roles.id, organizationMembers.roleId))
    .where(eq(organizationMembers.organizationId, organizationId))
    .orderBy(asc(organizationMembers.joinedAt), asc(users.id));
}

// Takes the organization's row lock until the transaction ends, so member changes in one
// organization run one at a time. Other organizations, and plain reads, are not blocked.
// Needs a Transaction: outside one the lock would be released immediately.
export async function lockOrganization(
  tx: Transaction,
  organizationId: string,
): Promise<{ ownerId: string } | null> {
  const [row] = await tx
    .select({ ownerId: organizations.ownerId })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .for("no key update");
  return row ?? null;
}

export interface RoleWithPermissions {
  id: string;
  name: string;
  permissions: string[];
}

async function findRole(executor: DbExecutor, where: SQL | undefined): Promise<RoleWithPermissions | null> {
  const rows = await executor
    .select({ id: roles.id, name: roles.name, permission: permissions.name })
    .from(roles)
    .leftJoin(rolePermissions, eq(rolePermissions.roleId, roles.id))
    .leftJoin(permissions, eq(permissions.id, rolePermissions.permissionId))
    .where(where);
  const [first] = rows;
  if (!first) return null;
  return {
    id: first.id,
    name: first.name,
    permissions: rows.flatMap((r) => (r.permission ? [r.permission] : [])),
  };
}

export const findRoleWithPermissions = (executor: DbExecutor, organizationId: string, name: string) =>
  findRole(executor, and(eq(roles.organizationId, organizationId), eq(roles.name, name)));

// Every role of one organization with its permissions, most permissions first.
export async function listRoles(executor: DbExecutor, organizationId: string): Promise<Omit<RoleWithPermissions, "id">[]> {
  const rows = await executor
    .select({ name: roles.name, permission: permissions.name })
    .from(roles)
    .leftJoin(rolePermissions, eq(rolePermissions.roleId, roles.id))
    .leftJoin(permissions, eq(permissions.id, rolePermissions.permissionId))
    .where(eq(roles.organizationId, organizationId));
  const byName = new Map<string, string[]>();
  for (const { name, permission } of rows) {
    const list = byName.get(name) ?? [];
    if (permission) list.push(permission);
    byName.set(name, list);
  }
  return [...byName]
    .map(([name, list]) => ({ name, permissions: list.sort() }))
    .sort((a, b) => b.permissions.length - a.permissions.length || a.name.localeCompare(b.name));
}

export const findRoleById = (executor: DbExecutor, id: string) => findRole(executor, eq(roles.id, id));

export async function updateMemberRole(
  executor: DbExecutor,
  ids: MemberIds,
  roleId: string,
): Promise<void> {
  await executor.update(organizationMembers).set({ roleId }).where(memberIs(ids));
}

export async function deleteMember(executor: DbExecutor, ids: MemberIds): Promise<void> {
  await executor.delete(organizationMembers).where(memberIs(ids));
}
