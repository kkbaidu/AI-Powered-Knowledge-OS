import { and, count, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { DbExecutor } from "../db/client.js";
import { driveConnections, driveFiles } from "../db/schema/index.js";
import { findMembership } from "../organizations/organizations.repository.js";
import { findVisibleWorkspace, type Workspace } from "../workspaces/workspaces.repository.js";

export type DriveConnection = typeof driveConnections.$inferSelect;
export type DriveFileRow = typeof driveFiles.$inferSelect;

// How often a folder is listed, and how long a worker's claim on a sync lasts without a
// heartbeat before another worker may take over.
export const SYNC_EVERY_MS = 15 * 60_000;
export const SYNC_LEASE_MS = 10 * 60_000;

export async function findConnection(executor: DbExecutor, workspaceId: string): Promise<DriveConnection | null> {
  const [row] = await executor.select().from(driveConnections).where(eq(driveConnections.workspaceId, workspaceId)).limit(1);
  return row ?? null;
}

// Connecting again (another account, or after Google revoked access) replaces the token
// and keeps the folder, so a reconnect picks up where the sync left off.
export async function saveConnection(
  executor: DbExecutor,
  values: { organizationId: string; workspaceId: string; connectedBy: string; googleEmail: string; refreshToken: string },
): Promise<DriveConnection> {
  const [row] = await executor
    .insert(driveConnections)
    .values({ ...values, status: "choosing_folder" })
    .onConflictDoUpdate({
      target: driveConnections.workspaceId,
      set: {
        connectedBy: values.connectedBy,
        googleEmail: values.googleEmail,
        refreshToken: values.refreshToken,
        lastError: null,
        // With a folder already chosen, back to syncing at once; without, still choosing.
        status: sql`case when ${driveConnections.folderId} is null then 'choosing_folder'::drive_connection_status else 'active'::drive_connection_status end`,
        syncRequestedAt: sql`case when ${driveConnections.folderId} is null then null else now() end`,
        updatedAt: new Date(),
      },
    })
    .returning();
  return row!;
}

export async function chooseFolder(executor: DbExecutor, id: string, folder: { id: string; name: string }) {
  const [row] = await executor
    .update(driveConnections)
    .set({ folderId: folder.id, folderName: folder.name, status: "active", lastError: null, syncRequestedAt: new Date() })
    .where(eq(driveConnections.id, id))
    .returning();
  return row!;
}

export async function requestSync(executor: DbExecutor, id: string): Promise<void> {
  await executor.update(driveConnections).set({ syncRequestedAt: new Date() }).where(eq(driveConnections.id, id));
}

// Takes one connection that is due, for one worker. SKIP LOCKED: two workers never claim
// the same one, and neither waits for the other.
export async function claimDueConnection(executor: DbExecutor, now = new Date()): Promise<DriveConnection | null> {
  const due = new Date(now.getTime() - SYNC_EVERY_MS);
  const stale = new Date(now.getTime() - SYNC_LEASE_MS);
  const rows = await executor.execute<{ id: string }>(sql`
    update ${driveConnections} set sync_started_at = ${now}
    where id = (
      select id from ${driveConnections}
      where status = 'active'
        and (sync_started_at is null or sync_started_at < ${stale})
        and (sync_requested_at is not null or last_synced_at is null or last_synced_at < ${due})
      order by sync_requested_at asc nulls last, last_synced_at asc nulls first
      limit 1
      for update skip locked
    )
    returning id`);
  const id = rows.rows[0]?.id;
  if (!id) return null;
  const [row] = await executor.select().from(driveConnections).where(eq(driveConnections.id, id));
  return row ?? null;
}

// Still working: keeps the claim. A long first sync (hundreds of files) outlasts the lease.
export async function heartbeat(executor: DbExecutor, id: string): Promise<void> {
  await executor.update(driveConnections).set({ syncStartedAt: new Date() }).where(eq(driveConnections.id, id));
}

// Ends a sync. A Sync now pressed while it ran is kept, so it runs again.
export async function finishSync(
  executor: DbExecutor,
  connection: DriveConnection,
  outcome: { error: string | null; status?: DriveConnection["status"]; synced: boolean },
): Promise<void> {
  const startedAt = connection.syncStartedAt ?? new Date();
  await executor
    .update(driveConnections)
    .set({
      lastError: outcome.error,
      ...(outcome.status ? { status: outcome.status } : {}),
      ...(outcome.synced ? { lastSyncedAt: new Date() } : {}),
      syncStartedAt: null,
      syncRequestedAt: sql`case when ${driveConnections.syncRequestedAt} <= ${startedAt} then null else ${driveConnections.syncRequestedAt} end`,
    })
    .where(eq(driveConnections.id, connection.id));
}

export function listDriveFiles(executor: DbExecutor, connectionId: string): Promise<DriveFileRow[]> {
  return executor.select().from(driveFiles).where(eq(driveFiles.connectionId, connectionId));
}

export async function saveDriveFile(
  executor: DbExecutor,
  values: Omit<typeof driveFiles.$inferInsert, "createdAt" | "updatedAt">,
): Promise<void> {
  const { name, mimeType, contentKey, sizeBytes, documentId, skipped } = values;
  await executor
    .insert(driveFiles)
    .values(values)
    .onConflictDoUpdate({
      target: [driveFiles.connectionId, driveFiles.fileId],
      set: { name, mimeType, contentKey, sizeBytes, documentId, skipped, updatedAt: new Date() },
    });
}

export async function deleteDriveFile(executor: DbExecutor, connectionId: string, fileId: string): Promise<void> {
  await executor.delete(driveFiles).where(and(eq(driveFiles.connectionId, connectionId), eq(driveFiles.fileId, fileId)));
}

// What the settings page shows: how many files are in, and which were left out and why.
export async function fileSummary(executor: DbExecutor, connectionId: string) {
  const [counts] = await executor
    .select({
      synced: count(driveFiles.documentId),
      skipped: sql<number>`count(*) filter (where ${driveFiles.skipped} is not null and ${driveFiles.documentId} is null)::int`,
    })
    .from(driveFiles)
    .where(eq(driveFiles.connectionId, connectionId));
  const skipped = await executor
    .select({ name: driveFiles.name, reason: driveFiles.skipped })
    .from(driveFiles)
    .where(and(eq(driveFiles.connectionId, connectionId), isNotNull(driveFiles.skipped), isNull(driveFiles.documentId)))
    .orderBy(driveFiles.name)
    .limit(50);
  return { synced: Number(counts?.synced ?? 0), skipped: counts?.skipped ?? 0, skippedFiles: skipped };
}

// The documents a connection brought in: removed with it on disconnect.
export async function connectionDocumentIds(executor: DbExecutor, connectionId: string): Promise<string[]> {
  const rows = await executor
    .select({ id: driveFiles.documentId })
    .from(driveFiles)
    .where(and(eq(driveFiles.connectionId, connectionId), isNotNull(driveFiles.documentId)));
  return rows.map((r) => r.id!);
}

// Is the document one a connection keeps? Such a document is changed in Drive, not here.
export async function isSyncedDocument(executor: DbExecutor, documentId: string): Promise<boolean> {
  const [row] = await executor.select({ id: driveFiles.fileId }).from(driveFiles).where(eq(driveFiles.documentId, documentId)).limit(1);
  return Boolean(row);
}

// A sync reads with the connecting person's Google account and writes into the workspace
// as them, so it runs only while they could still do it themselves: still an active member
// allowed to manage integrations, and still able to see the workspace.
export async function connectorStillAllowed(executor: DbExecutor, connection: DriveConnection): Promise<Workspace | null> {
  if (!connection.connectedBy) return null;
  const membership = await findMembership(executor, { organizationId: connection.organizationId, userId: connection.connectedBy });
  if (!membership || membership.status !== "active" || !membership.permissions.includes("integration.manage")) return null;
  const viewer = { organizationId: connection.organizationId, userId: connection.connectedBy, permissions: new Set(membership.permissions) };
  return findVisibleWorkspace(executor, viewer, connection.workspaceId);
}


// Google's revoke ends the whole grant between that account and this OAuth client, not one
// token: every connection made with the same Google account stops. So a token is revoked
// only when no other connection uses the account.
export async function accountInUse(executor: DbExecutor, googleEmail: string, exceptId: string | null): Promise<boolean> {
  const rows = await executor
    .select({ id: driveConnections.id })
    .from(driveConnections)
    .where(eq(driveConnections.googleEmail, googleEmail));
  return rows.some((r) => r.id !== exceptId);
}
