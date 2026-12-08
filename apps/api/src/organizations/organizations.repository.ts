import { and, eq } from "drizzle-orm";
import type { DbExecutor } from "../db/client.js";
import { organizationMembers, organizations, roles } from "../db/schema/index.js";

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
