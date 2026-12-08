import { and, asc, eq } from "drizzle-orm";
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
    })
    .from(organizationMembers)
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

export async function findRoleWithPermissions(
  executor: DbExecutor,
  organizationId: string,
  name: string,
): Promise<{ id: string; permissions: string[] } | null> {
  const rows = await executor
    .select({ id: roles.id, permission: permissions.name })
    .from(roles)
    .leftJoin(rolePermissions, eq(rolePermissions.roleId, roles.id))
    .leftJoin(permissions, eq(permissions.id, rolePermissions.permissionId))
    .where(and(eq(roles.organizationId, organizationId), eq(roles.name, name)));
  const [first] = rows;
  if (!first) return null;
  return { id: first.id, permissions: rows.flatMap((r) => (r.permission ? [r.permission] : [])) };
}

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
