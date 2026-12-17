import { and, asc, eq, gt, sql } from "drizzle-orm";
import type { DbExecutor } from "../db/client.js";
import { emailSuppressions, organizationInvitations, organizationMembers, roles, users } from "../db/schema/index.js";

export type Invitation = typeof organizationInvitations.$inferSelect;
export type NewInvitation = Pick<
  typeof organizationInvitations.$inferInsert,
  "organizationId" | "email" | "roleId" | "tokenHash" | "invitedBy" | "expiresAt"
>;

// Inviting the same address again replaces the pending invitation, so the old link dies.
export async function upsertInvitation(
  executor: DbExecutor,
  values: NewInvitation,
): Promise<Invitation> {
  const { roleId, tokenHash, invitedBy, expiresAt } = values;
  const [row] = await executor
    .insert(organizationInvitations)
    .values(values)
    .onConflictDoUpdate({
      target: [organizationInvitations.organizationId, organizationInvitations.email],
      set: { roleId, tokenHash, invitedBy, expiresAt, updatedAt: new Date() },
    })
    .returning();
  if (!row) throw new Error("Invitation upsert returned no row");
  return row;
}

export function listPendingInvitations(executor: DbExecutor, organizationId: string, now: Date) {
  return executor
    .select({
      id: organizationInvitations.id,
      email: organizationInvitations.email,
      role: roles.name,
      invitedBy: organizationInvitations.invitedBy,
      expiresAt: organizationInvitations.expiresAt,
      // "bounce" or "complaint" when Atlas won't mail this address (ADR-054), else null: the
      // inviter can see the invitation never arrived, and check the address.
      undeliverable: emailSuppressions.reason,
    })
    .from(organizationInvitations)
    .innerJoin(roles, eq(roles.id, organizationInvitations.roleId))
    .leftJoin(emailSuppressions, eq(emailSuppressions.address, organizationInvitations.email))
    .where(
      and(
        eq(organizationInvitations.organizationId, organizationId),
        gt(organizationInvitations.expiresAt, now),
      ),
    )
    .orderBy(asc(organizationInvitations.email));
}

export async function findInvitationByTokenHash(
  executor: DbExecutor,
  tokenHash: string,
): Promise<Invitation | null> {
  const [row] = await executor
    .select()
    .from(organizationInvitations)
    .where(eq(organizationInvitations.tokenHash, tokenHash))
    .limit(1);
  return row ?? null;
}

// Single use, as one atomic statement: only one request can ever delete the row and get it
// back. Matching on the token hash means a replaced invitation no longer matches.
export async function consumeInvitation(
  executor: DbExecutor,
  tokenHash: string,
  now: Date,
): Promise<Invitation | null> {
  const [row] = await executor
    .delete(organizationInvitations)
    .where(
      and(
        eq(organizationInvitations.tokenHash, tokenHash),
        gt(organizationInvitations.expiresAt, now),
      ),
    )
    .returning();
  return row ?? null;
}

// Scoped by organization, so an id from another tenant matches nothing.
export async function deleteInvitation(
  executor: DbExecutor,
  organizationId: string,
  id: string,
): Promise<{ email: string } | null> {
  const [row] = await executor
    .delete(organizationInvitations)
    .where(
      and(
        eq(organizationInvitations.id, id),
        eq(organizationInvitations.organizationId, organizationId),
      ),
    )
    .returning({ email: organizationInvitations.email });
  return row ?? null;
}

export async function isEmailMember(
  executor: DbExecutor,
  organizationId: string,
  email: string,
): Promise<boolean> {
  const rows = await executor
    .select({ id: organizationMembers.id })
    .from(organizationMembers)
    .innerJoin(users, eq(users.id, organizationMembers.userId))
    .where(
      and(
        eq(organizationMembers.organizationId, organizationId),
        sql`lower(${users.email}) = ${email.toLowerCase()}`,
      ),
    )
    .limit(1);
  return rows.length > 0;
}
