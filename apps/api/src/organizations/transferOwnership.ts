import { eq } from "drizzle-orm";
import { recordAudit } from "../audit/audit.js";
import type { Database } from "../db/client.js";
import { organizations, users } from "../db/schema/index.js";
import { BusinessRuleError, NotFoundError, PermissionError } from "../types/errors.js";
import { findRoleWithPermissions, lockOrganization, updateMemberRole } from "./members.repository.js";
import { findMembership } from "./organizations.repository.js";

export interface OwnershipTransfer {
  organizationId: string;
  actorId: string; // must be the owner now
  newOwnerId: string;
}

// Hands owner_id to another active member (ADR-052). They become an Owner; the previous owner
// becomes an Admin, so the organization they gave away can't still be deleted by them. The new
// owner can raise them back to Owner if both should be.
export async function transferOwnership(
  db: Database,
  { organizationId, actorId, newOwnerId }: OwnershipTransfer,
): Promise<{ previousOwnerRole: string }> {
  return db.transaction(async (tx) => {
    // The organization first, as every member change does: two transfers, or a transfer and
    // a role change, run one at a time.
    const organization = await lockOrganization(tx, organizationId);
    const actor = await findMembership(tx, { organizationId, userId: actorId });
    if (!organization || !actor || actor.status !== "active") {
      throw new NotFoundError("Organization not found", "ORGANIZATION_NOT_FOUND");
    }
    // Holding the Owner role isn't enough: only the one accountable person hands it on.
    if (organization.ownerId !== actorId) {
      throw new PermissionError("Only the organization's owner can transfer it", "NOT_THE_OWNER");
    }
    if (newOwnerId === actorId) {
      throw new BusinessRuleError("You already own this organization", "ALREADY_THE_OWNER");
    }

    // Then the new owner's account, held against deletion until this commits. An account
    // deletion already under way finishes first, and the member is simply gone; one that
    // starts later waits, then finds the organization and refuses (ADR-051).
    const [account] = await tx
      .select({ status: users.status })
      .from(users)
      .where(eq(users.id, newOwnerId))
      .for("key share");
    const member = account && (await findMembership(tx, { organizationId, userId: newOwnerId }));
    if (!account || !member || member.status !== "active") {
      throw new NotFoundError("Member not found", "MEMBER_NOT_FOUND");
    }
    if (account.status !== "active") {
      throw new BusinessRuleError("That account isn't active, so it can't own the organization", "ACCOUNT_NOT_ACTIVE");
    }

    const owner = await findRoleWithPermissions(tx, organizationId, "Owner");
    const admin = await findRoleWithPermissions(tx, organizationId, "Admin");
    if (!owner || !admin) throw new NotFoundError("Role not found", "ROLE_NOT_FOUND");

    await tx.update(organizations).set({ ownerId: newOwnerId }).where(eq(organizations.id, organizationId));
    await updateMemberRole(tx, { organizationId, userId: newOwnerId }, owner.id);
    await updateMemberRole(tx, { organizationId, userId: actorId }, admin.id);

    await recordAudit(tx, {
      organizationId,
      actorId,
      action: "organization.ownership_transferred",
      target: { type: "user", id: newOwnerId },
      metadata: {
        newOwnerRole: { from: member.role, to: owner.name },
        previousOwnerRole: { from: actor.role, to: admin.name },
      },
    });
    return { previousOwnerRole: admin.name };
  });
}
