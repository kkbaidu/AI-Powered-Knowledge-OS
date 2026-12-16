import { recordAudit } from "../audit/audit.js";
import { queueEmail } from "../email/outbox.js";
import { invitationEmail } from "../email/templates.js";
import { generateRefreshToken, hashRefreshToken } from "../auth/tokens.js";
import { findUserById } from "../auth/users.repository.js";
import type { Database } from "../db/client.js";
import { BusinessRuleError, NotFoundError, PermissionError } from "../types/errors.js";
import {
  consumeInvitation,
  findInvitationByTokenHash,
  isEmailMember,
  upsertInvitation,
} from "./invitations.repository.js";
import type { CreateInvitationInput } from "./invitations.schemas.js";
import { findRoleById, findRoleWithPermissions, lockOrganization } from "./members.repository.js";
import { assertWithinOwnPermissions, lockAsActor } from "./members.service.js";
import { findMembership, findOrganizationById, insertMember } from "./organizations.repository.js";
import { toPublicOrganization, type PublicOrganization } from "./organizations.service.js";

export const INVITATION_TTL_DAYS = 7;

export interface CreatedInvitation {
  invitation: { id: string; email: string; role: string; expiresAt: Date };
  // Emailed to the invitee, and also shown once to the inviter, who can pass it on if the
  // email doesn't arrive. Only its hash is stored. Only the invited address can use it.
  token: string;
}

// The link in the email. The token goes after "#": a fragment is never sent to a server,
// so it stays out of access logs, proxies and the Referer header (ADR-036).
export const invitationUrl = (appUrl: string, token: string) => `${appUrl}/#invitation=${token}`;

// Never looks at whether the address has an account, so inviting cannot be used to find
// out who is registered. Only "already in this organization" is reported, and members can
// see that list anyway.
export async function createInvitation(
  db: Database,
  organizationId: string,
  inviterId: string,
  input: CreateInvitationInput,
  appUrl: string,
): Promise<CreatedInvitation> {
  return db.transaction(async (tx) => {
    const inviter = await lockAsActor(tx, organizationId, inviterId, "member.invite");
    const role = await findRoleWithPermissions(tx, organizationId, input.role);
    if (!role) throw new NotFoundError("Role not found", "ROLE_NOT_FOUND");
    assertWithinOwnPermissions(inviter.permissions, role.permissions);
    if (await isEmailMember(tx, organizationId, input.email)) {
      throw new BusinessRuleError("This person is already a member", "ALREADY_MEMBER");
    }

    // Same kind of secret as a refresh token: 256 random bits, stored only as a hash.
    const token = generateRefreshToken();
    const { id, email, expiresAt } = await upsertInvitation(tx, {
      organizationId,
      email: input.email,
      roleId: role.id,
      tokenHash: hashRefreshToken(token),
      invitedBy: inviterId,
      expiresAt: new Date(Date.now() + INVITATION_TTL_DAYS * 86_400_000),
    });
    // In this transaction: no invitation without its email, and no email for an
    // invitation that rolled back.
    const organization = await findOrganizationById(tx, organizationId);
    const inviterAccount = await findUserById(tx, inviterId);
    await queueEmail(tx, {
      organizationId,
      kind: "invitation",
      to: email,
      ...invitationEmail({
        organizationName: organization!.name,
        inviterName: inviterAccount?.displayName ?? inviterAccount?.email ?? "Someone",
        role: input.role,
        url: invitationUrl(appUrl, token),
        expiresAt,
      }),
    });
    await recordAudit(tx, {
      organizationId,
      actorId: inviterId,
      action: "invitation.created",
      target: { type: "invitation", id },
      metadata: { email, role: input.role },
    });
    return { invitation: { id, email, role: input.role, expiresAt }, token };
  });
}

// One answer for unknown, expired, used, revoked and no-longer-backed invitations.
const invalidInvitation = () =>
  new NotFoundError("This invitation is not valid any more", "INVITATION_INVALID");

export interface InvitationPreview {
  organizationName: string;
  inviterName: string;
  role: string;
  email: string;
  expiresAt: Date;
}

// What the link is for, before the person signs in or creates an account, so the page can
// say who invited them to what, and fill in the address it was sent to. Anyone holding
// the token may see this, which is the person it was emailed to: the token is 256 random
// bits, so it cannot be guessed, and only the invited address can accept it.
export async function previewInvitation(db: Database, token: string): Promise<InvitationPreview> {
  const found = await findInvitationByTokenHash(db, hashRefreshToken(token));
  if (!found || found.expiresAt <= new Date()) throw invalidInvitation();
  const [organization, role, inviter] = await Promise.all([
    findOrganizationById(db, found.organizationId),
    findRoleById(db, found.roleId),
    findUserById(db, found.invitedBy),
  ]);
  if (!organization || !role) throw invalidInvitation();
  return {
    organizationName: organization.name,
    inviterName: inviter?.displayName ?? inviter?.email ?? "Someone",
    role: role.name,
    email: found.email,
    expiresAt: found.expiresAt,
  };
}

export interface AcceptedInvitation {
  organization: PublicOrganization;
  role: string;
}

export async function acceptInvitation(
  db: Database,
  userId: string,
  token: string,
): Promise<AcceptedInvitation> {
  const tokenHash = hashRefreshToken(token);

  return db.transaction(async (tx) => {
    const found = await findInvitationByTokenHash(tx, tokenHash);
    if (!found) throw invalidInvitation();

    // A forwarded or leaked link is useless to anyone signed in under another address.
    const user = await findUserById(tx, userId);
    if (user?.email.toLowerCase() !== found.email) {
      throw new PermissionError(
        "This invitation was sent to a different email address",
        "INVITATION_EMAIL_MISMATCH",
      );
    }

    // Organization first, then the invitation: the same order createInvitation uses, so
    // the two can never deadlock.
    await lockOrganization(tx, found.organizationId);
    const invitation = await consumeInvitation(tx, tokenHash, new Date());
    if (!invitation) throw invalidInvitation();
    const { organizationId, roleId, invitedBy } = invitation;

    // The inviter must still be allowed to give this role. Otherwise someone about to be
    // removed could invite a second account of their own and walk back in with it.
    const role = await findRoleById(tx, roleId);
    const inviter = await findMembership(tx, { organizationId, userId: invitedBy });
    const inviterAccount = await findUserById(tx, invitedBy);
    if (
      !role ||
      inviter?.status !== "active" ||
      inviterAccount?.status !== "active" ||
      !inviter.permissions.includes("member.invite") ||
      !role.permissions.every((p) => inviter.permissions.includes(p))
    ) {
      throw invalidInvitation();
    }

    const organization = await findOrganizationById(tx, organizationId);
    if (!organization) throw invalidInvitation();
    if (await findMembership(tx, { organizationId, userId })) {
      throw new BusinessRuleError("You are already a member", "ALREADY_MEMBER");
    }
    await insertMember(tx, { organizationId, userId, roleId });
    await recordAudit(tx, {
      organizationId,
      actorId: userId,
      action: "invitation.accepted",
      target: { type: "invitation", id: invitation.id },
      metadata: { role: role.name, invitedBy },
    });
    return { organization: toPublicOrganization(organization), role: role.name };
  });
}
