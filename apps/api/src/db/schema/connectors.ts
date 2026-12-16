import { sql } from "drizzle-orm";
import { foreignKey, index, integer, pgEnum, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { documents } from "./documents.js";
import { timestamps, users } from "./identity.js";
import { workspaces } from "./workspaces.js";

// choosing_folder: Google said yes, and the person has yet to pick the folder.
// active: synced on a schedule. needs_reconnect: Google stopped accepting the token
// (revoked, expired, or the account lost access), so nothing syncs until someone reconnects.
export const driveConnectionStatus = pgEnum("drive_connection_status", ["choosing_folder", "active", "needs_reconnect"]);

/* ───────────── drive connections ───────────── */
// A Google Drive folder kept in step with a workspace (ADR-043). One per workspace.
export const driveConnections = pgTable(
  "drive_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    // Whose Google account reads the folder. SET NULL: the connection is stopped (see
    // the sync) rather than deleted, so its documents stay until someone decides.
    connectedBy: uuid("connected_by").references(() => users.id, { onDelete: "set null" }),
    googleEmail: text("google_email").notNull(),
    // Sealed with the connector key (infra/secretBox.ts); never stored or logged in clear.
    refreshToken: text("refresh_token").notNull(),
    folderId: text("folder_id"),
    folderName: text("folder_name"),
    status: driveConnectionStatus("status").notNull().default("choosing_folder"),
    // A code, not a message (as documents.failure_reason): what went wrong last time.
    lastError: text("last_error"),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    // Someone pressed Sync now (or picked a folder): sync before the schedule says to.
    syncRequestedAt: timestamp("sync_requested_at", { withTimezone: true }),
    // A worker's claim on the sync. A claim older than the lease is taken over, so a
    // worker that died mid-sync never blocks the folder for good.
    syncStartedAt: timestamp("sync_started_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("drive_connections_workspace_uq").on(t.workspaceId),
    // The scheduler's question: which active connections are due.
    index("drive_connections_due_idx").on(t.lastSyncedAt).where(sql`${t.status} = 'active'`),
    foreignKey({
      name: "drive_connections_workspace_same_org_fk",
      columns: [t.workspaceId, t.organizationId],
      foreignColumns: [workspaces.id, workspaces.organizationId],
    }).onDelete("cascade"),
  ],
);

// Why a file in the folder is not in the workspace.
export const driveFileSkip = pgEnum("drive_file_skip", ["unsupported_type", "too_large", "duplicate", "download_failed"]);

/* ───────────── drive files ───────────── */
// Each file the folder holds, and the document it became. Keyed by Drive's file id, so a
// renamed or moved file inside the folder is the same file, not a new one.
export const driveFiles = pgTable(
  "drive_files",
  {
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => driveConnections.id, { onDelete: "cascade" }),
    fileId: text("file_id").notNull(),
    name: text("name").notNull(),
    mimeType: text("mime_type").notNull(),
    // What says the content changed: Drive's MD5 for uploaded files, the modified time
    // for Google Docs (which have no MD5). Null until the content is in.
    contentKey: text("content_key"),
    sizeBytes: integer("size_bytes"),
    // SET NULL when the document goes another way than the sync (its workspace deleted).
    documentId: uuid("document_id").references(() => documents.id, { onDelete: "set null" }),
    skipped: driveFileSkip("skipped"),
    ...timestamps,
  },
  (t) => [primaryKey({ columns: [t.connectionId, t.fileId] }), index("drive_files_document_id_idx").on(t.documentId)],
);
