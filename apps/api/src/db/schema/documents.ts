import { foreignKey, index, integer, pgEnum, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { timestamps, users } from "./identity.js";
import { workspaces } from "./workspaces.js";

// uploaded: stored, waiting for processing. The rest are set by the ingestion worker.
export const documentStatus = pgEnum("document_status", ["uploaded", "processing", "ready", "failed"]);

/* ───────────── documents ───────────── */
export const documents = pgTable(
  "documents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    // the original file name; for display only, never part of a storage path
    name: text("name").notNull(),
    // decided by the server from the content, never taken from the client
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    // SHA-256 of the content
    checksum: text("checksum").notNull(),
    storageKey: text("storage_key").notNull(),
    status: documentStatus("status").notNull().default("uploaded"),
    // SET NULL: the document outlives the person who uploaded it
    uploadedBy: uuid("uploaded_by").references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [
    // The same file once per workspace, so it is never processed and embedded twice.
    // Also serves "list this workspace's documents".
    uniqueIndex("documents_workspace_checksum_uq").on(t.workspaceId, t.checksum),
    index("documents_uploaded_by_idx").on(t.uploadedBy),
    foreignKey({
      name: "documents_workspace_same_org_fk",
      columns: [t.workspaceId, t.organizationId],
      foreignColumns: [workspaces.id, workspaces.organizationId],
    }).onDelete("cascade"),
  ],
);
