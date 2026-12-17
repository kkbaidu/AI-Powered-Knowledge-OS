import { recordAudit } from "../audit/audit.js";
import type { Database, Transaction } from "../db/client.js";
import type { PermissionName } from "../db/seed-data.js";
import { BusinessRuleError, NotFoundError, PermissionError } from "../types/errors.js";
import {
  deleteMember,
  findRoleWithPermissions,
  lockOrganization,
  updateMemberRole,
} from "./members.repository.js";
import { findMembership } from "./organizations.repository.js";

export interface MemberChange {
  organizationId: string;
  actorId: string; // who is making the change
  targetId: string; // whose membership changes
}

// You may only manage, or hand out, a role whose permissions are all ones you have. That
// one rule stops an Admin from promoting anyone (themselves included) to Owner and from
// touching an Owner, and it keeps working for custom roles because it never looks at names.
export function assertWithinOwnPermissions(actor: string[], role: string[]): void {
  if (!role.every((permission) => actor.includes(permission))) {
    throw new PermissionError(
      "You cannot manage a role with more permissions than your own",
      "ROLE_ABOVE_YOUR_OWN",
    );
  }
}

// Locks the organization, then checks the actor. The order matters: requireMembership ran
// earlier, and the actor may have been demoted or removed since. Without this, two Admins
// demoting each other at the same moment would both succeed.
export async function lockAsActor(
  tx: Transaction,
  organizationId: string,
  actorId: string,
  requiredPermission: PermissionName | null,
): Promise<{ ownerId: string; permissions: string[] }> {
  const organization = await lockOrganization(tx, organizationId);
  const actor = await findMembership(tx, { organizationId, userId: actorId });
  if (!organization || !actor || actor.status !== "active") {
    throw new NotFoundError("Organization not found", "ORGANIZATION_NOT_FOUND");
  }
  if (requiredPermission && !actor.permissions.includes(requiredPermission)) {
    throw new PermissionError(`Missing permission: ${requiredPermission}`, "PERMISSION_DENIED");
  }
  return { ownerId: organization.ownerId, permissions: actor.permissions };
}

// Checks everything both operations share, then runs the change, all under the lock.
async function changeMember(
  db: Database,
  { organizationId, actorId, targetId }: MemberChange,
  requiredPermission: PermissionName | null,
  apply: (tx: Transaction, actorPermissions: string[], targetRole: string) => Promise<void>,
): Promise<void> {
  await db.transaction(async (tx) => {
    const actor = await lockAsActor(tx, organizationId, actorId, requiredPermission);

    const target = await findMembership(tx, { organizationId, userId: targetId });
    if (!target) throw new NotFoundError("Member not found", "MEMBER_NOT_FOUND");

    // The person in owner_id always keeps their Owner membership, so an organization can
    // never end up with nobody in charge. Simpler and safer than counting Owners.
    if (targetId === actor.ownerId) {
      throw new BusinessRuleError(
        "The organization's owner can't be changed or removed. They can transfer ownership to someone else first.",
        "ORGANIZATION_OWNER_PROTECTED",
      );
    }
    assertWithinOwnPermissions(actor.permissions, target.permissions);

    await apply(tx, actor.permissions, target.role);
  });
}

export async function changeMemberRole(
  db: Database,
  change: MemberChange,
  roleName: string,
): Promise<void> {
  await changeMember(db, change, "member.manage_roles", async (tx, actorPermissions, currentRole) => {
    const role = await findRoleWithPermissions(tx, change.organizationId, roleName);
    if (!role) throw new NotFoundError("Role not found", "ROLE_NOT_FOUND");
    assertWithinOwnPermissions(actorPermissions, role.permissions);
    await updateMemberRole(
      tx,
      { organizationId: change.organizationId, userId: change.targetId },
      role.id,
    );
    if (currentRole !== role.name) {
      await recordAudit(tx, {
        organizationId: change.organizationId,
        actorId: change.actorId,
        action: "member.role_changed",
        target: { type: "user", id: change.targetId },
        metadata: { role: { from: currentRole, to: role.name } },
      });
    }
  });
}

// Removing yourself is leaving, which needs no permission.
export async function removeMember(db: Database, change: MemberChange): Promise<void> {
  const leaving = change.actorId === change.targetId;
  await changeMember(db, change, leaving ? null : "member.remove", async (tx, _actor, role) => {
    await deleteMember(tx, { organizationId: change.organizationId, userId: change.targetId });
    await recordAudit(tx, {
      organizationId: change.organizationId,
      actorId: change.actorId,
      action: leaving ? "member.left" : "member.removed",
      target: { type: "user", id: change.targetId },
      metadata: { role },
    });
  });
}
