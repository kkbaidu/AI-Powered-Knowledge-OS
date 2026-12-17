import { and, eq, isNull } from "drizzle-orm";
import { recordAudit } from "../audit/audit.js";
import type { Database } from "../db/client.js";
import { emailOutbox, organizationMembers, organizations, roles, users } from "../db/schema/index.js";
import { BusinessRuleError, NotFoundError } from "../types/errors.js";
import { verifyPassword } from "./passwords.js";

export interface AccountProof {
  password?: string | undefined;
  email?: string | undefined;
}

// Deletes the signed-in person's account (ADR-051). Refused while they own an organization:
// it would be left without anyone accountable (owner_id is RESTRICT for that reason), so they
// delete it first or someone else takes it over. In one transaction:
// - each organization they belong to records that they left, with no name: the account is gone;
// - their own account emails (password resets, confirmations) leave the outbox;
// - the user row goes, and with it sessions, sign-in links, Google sign-in links,
//   memberships, and through those their conversations and agent runs. Documents and agents
//   they made stay with the organization, no longer naming them.
export async function deleteAccount(db: Database, userId: string, proof: AccountProof): Promise<void> {
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user) throw new NotFoundError("Account not found", "USER_NOT_FOUND");

  if (user.passwordHash) {
    // Always checked, so a wrong password and a missing one take the same time.
    if (!(await verifyPassword(user.passwordHash, proof.password ?? ""))) {
      throw new BusinessRuleError("That password isn't right.", "WRONG_PASSWORD");
    }
  } else if (proof.email !== user.email.toLowerCase()) {
    throw new BusinessRuleError("Type your email address exactly as shown to delete your account.", "CONFIRMATION_MISMATCH");
  }

  await db.transaction(async (tx) => {
    // Locked first: creating an organization needs a key-share lock on its owner's row, so
    // one created meanwhile either committed before this (and is found below) or waits and
    // then fails on the missing owner. No organization is ever left without one.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
    const owned = await tx.select({ name: organizations.name }).from(organizations).where(eq(organizations.ownerId, userId));
    if (owned.length > 0) {
      const names = owned.map((o) => o.name).join(", ");
      throw new BusinessRuleError(
        `You own ${names}. On the Team page, hand ${owned.length === 1 ? "it" : "each"} to someone else or delete ${owned.length === 1 ? "it" : "them"}, then your account.`,
        "OWNS_ORGANIZATIONS",
      );
    }
    const memberships = await tx
      .select({ organizationId: organizationMembers.organizationId, role: roles.name })
      .from(organizationMembers)
      .innerJoin(roles, eq(roles.id, organizationMembers.roleId))
      .where(eq(organizationMembers.userId, userId));
    for (const m of memberships) {
      await recordAudit(tx, {
        organizationId: m.organizationId,
        actorId: userId,
        action: "member.left",
        target: { type: "user", id: userId },
        metadata: { role: m.role, accountDeleted: true },
      });
    }
    await recordAudit(tx, {
      organizationId: null,
      actorId: userId,
      action: "account.deleted",
      target: { type: "user", id: userId },
      metadata: { organizationsLeft: memberships.length },
    });
    await tx.delete(emailOutbox).where(and(isNull(emailOutbox.organizationId), eq(emailOutbox.toAddress, user.email)));
    await tx.delete(users).where(eq(users.id, userId));
  });
}
