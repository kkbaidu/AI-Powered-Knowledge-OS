import { count, eq } from "drizzle-orm";
import { recordAudit } from "../audit/audit.js";
import type { DbExecutor } from "../db/client.js";
import {
  documents,
  driveConnections,
  emailOutbox,
  fileDeletions,
  organizationMembers,
  organizations,
  workspaces,
} from "../db/schema/index.js";
import { BusinessRuleError, NotFoundError } from "../types/errors.js";

const KEYS_PER_INSERT = 1_000;

export interface DeletedOrganization {
  // Drive access to revoke at Google once the deletion is committed (sealed tokens).
  driveGrants: { googleEmail: string; refreshToken: string }[];
  documents: number;
}

// Deletes an organization and everything in it (ADR-049). One transaction:
// - the organization and its workspaces are locked first, so an upload or a Drive sync
//   that lands meanwhile waits, then fails on the missing workspace, instead of adding a
//   document after its files were listed;
// - every file is queued in file_deletions, for the worker to remove from storage;
// - its unsent and sent emails go (they hold addresses and, unsent, invitation links);
// - the audit log records the deletion, and keeps the organization's earlier events;
// - deleting the organization row cascades to everything else in the database.
export async function deleteOrganization(
  db: DbExecutor,
  organizationId: string,
  actorId: string,
  confirmName: string,
): Promise<DeletedOrganization> {
  return db.transaction(async (tx) => {
    const [organization] = await tx.select().from(organizations).where(eq(organizations.id, organizationId)).for("update");
    if (!organization) throw new NotFoundError("Organization not found", "ORGANIZATION_NOT_FOUND");
    if (organization.name !== confirmName) {
      throw new BusinessRuleError("Type the organization's name exactly as shown to delete it.", "CONFIRMATION_MISMATCH");
    }

    const spaces = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.organizationId, organizationId))
      .for("update");
    const keys = (
      await tx.select({ key: documents.storageKey }).from(documents).where(eq(documents.organizationId, organizationId))
    ).map((r) => r.key);
    for (let i = 0; i < keys.length; i += KEYS_PER_INSERT) {
      const batch = keys.slice(i, i + KEYS_PER_INSERT).map((storageKey) => ({ storageKey }));
      await tx.insert(fileDeletions).values(batch).onConflictDoNothing();
    }

    const driveGrants = await tx
      .select({ googleEmail: driveConnections.googleEmail, refreshToken: driveConnections.refreshToken })
      .from(driveConnections)
      .where(eq(driveConnections.organizationId, organizationId));
    const [members] = await tx
      .select({ n: count() })
      .from(organizationMembers)
      .where(eq(organizationMembers.organizationId, organizationId));

    await tx.delete(emailOutbox).where(eq(emailOutbox.organizationId, organizationId));
    await recordAudit(tx, {
      organizationId,
      actorId,
      action: "organization.deleted",
      target: { type: "organization", id: organizationId },
      metadata: {
        name: organization.name,
        slug: organization.slug,
        workspaces: spaces.length,
        documents: keys.length,
        members: members?.n ?? 0,
        driveConnections: driveGrants.length,
      },
    });
    await tx.delete(organizations).where(eq(organizations.id, organizationId));
    return { driveGrants, documents: keys.length };
  });
}
