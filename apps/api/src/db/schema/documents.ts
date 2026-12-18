import { sql } from "drizzle-orm";
import {
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";
import { EMBEDDING_DIMENSIONS } from "../../ai/embeddings.js";
import type { PassageRows } from "../../tables/rows.js";
import { timestamps, users } from "./identity.js";
import { workspaces } from "./workspaces.js";

// uploaded: stored, waiting for processing. The rest are set by the ingestion worker.
export const documentStatus = pgEnum("document_status", ["uploaded", "processing", "ready", "failed"]);

// Why processing gave up. A code, not an error message: messages can contain internals.
export const documentFailureReason = pgEnum("document_failure_reason", [
  "unreadable_file", // corrupt, password-protected, or not really this type
  "no_text", // nothing to extract: no text, and no scanned pages to read
  "too_much_text",
  "too_many_scanned_pages", // more than MAX_SCANNED_PAGES pages to read from images
  "processing_error", // kept failing for another reason
]);

// upload: a person added it. agent: an agent's note (save_note). google_drive: synced from
// a connected folder (ADR-043). Only uploads start agent runs: an agent that reacts to new
// documents cannot set itself off, and connecting a folder of 500 files starts no 500 runs.
export const documentOrigin = pgEnum("document_origin", ["upload", "agent", "google_drive"]);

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
    failureReason: documentFailureReason("failure_reason"),
    // Counts every start, including ones where the worker crashed. Also identifies an
    // attempt, so a worker that has been replaced cannot save its result.
    processingAttempts: integer("processing_attempts").notNull().default(0),
    // Which model made its chunks' vectors. A question must be embedded by the same model,
    // so this says which documents to process again after a model change.
    embeddingModel: text("embedding_model"),
    // Which version of the reading code made its passages (ingestion/readerVersion.ts).
    readerVersion: integer("reader_version").notNull().default(1),
    // Asked to be read again (ADR-064). It stays `ready`, found by its current passages,
    // until the new ones replace them; a failure is noted here and changes nothing else.
    reprocessRequestedAt: timestamp("reprocess_requested_at", { withTimezone: true }),
    reprocessAttempts: integer("reprocess_attempts").notNull().default(0),
    reprocessFailure: documentFailureReason("reprocess_failure"),
    // SET NULL: the document outlives the person who uploaded it
    uploadedBy: uuid("uploaded_by").references(() => users.id, { onDelete: "set null" }),
    origin: documentOrigin("origin").notNull().default("upload"),
    ...timestamps,
  },
  (t) => [
    // The same file once per workspace, so it is never processed and embedded twice.
    // Also serves "list this workspace's documents".
    uniqueIndex("documents_workspace_checksum_uq").on(t.workspaceId, t.checksum),
    index("documents_uploaded_by_idx").on(t.uploadedBy),
    // for the sweep that finds unfinished documents; finished ones are not in it
    index("documents_unfinished_idx").on(t.updatedAt).where(sql`${t.status} in ('uploaded', 'processing')`),
    index("documents_reprocess_idx").on(t.updatedAt).where(sql`${t.reprocessRequestedAt} is not null`),
    // target for composite foreign keys (see roles_id_org_uq)
    unique("documents_id_workspace_org_uq").on(t.id, t.workspaceId, t.organizationId),
    foreignKey({
      name: "documents_workspace_same_org_fk",
      columns: [t.workspaceId, t.organizationId],
      foreignColumns: [workspaces.id, workspaces.organizationId],
    }).onDelete("cascade"),
  ],
);

// Postgres's word index type. Drizzle has none built in.
const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });

/* ───────────── document_chunks ───────────── */
// The pieces of text that search finds and the AI reads and cites.
export const documentChunks = pgTable(
  "document_chunks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    documentId: uuid("document_id").notNull(),
    // Repeated from the document so search can filter by workspace without a join.
    workspaceId: uuid("workspace_id").notNull(),
    organizationId: uuid("organization_id").notNull(),
    position: integer("position").notNull(), // 0, 1, 2... within the document
    content: text("content").notNull(),
    section: text("section"), // "Authentication > OAuth"; null when there are no headings
    page: integer("page"), // where the chunk starts; only PDFs have pages (a slide, or a range of rows, is a section)
    // Spreadsheets only: the same rows with their exact values, for totals (ADR-062).
    rows: jsonb("rows").$type<PassageRows>(),
    // The chunk's meaning as a point in space: similar text, nearby points.
    embedding: vector("embedding", { dimensions: EMBEDDING_DIMENSIONS }).notNull(),
    // The words of the heading path and the text, kept up to date by Postgres itself.
    // 'simple' does not stem or drop words, so codes like ERR_AUTH_401 and any language work.
    searchVector: tsvector("search_vector")
      .notNull()
      .generatedAlwaysAs(sql`to_tsvector('simple', coalesce(section, '') || ' ' || content)`),
    // Set when a new reading of the document took its place (ADR-064). Search no longer finds
    // it; it stays for as long as an answer cites it, so the answer still shows its evidence.
    replacedAt: timestamp("replaced_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("document_chunks_document_position_uq").on(t.documentId, t.position).where(sql`${t.replacedAt} is null`),
    index("document_chunks_replaced_idx").on(t.replacedAt).where(sql`${t.replacedAt} is not null`),
    index("document_chunks_workspace_id_idx").on(t.workspaceId),
    // Approximate nearest-neighbour search by cosine distance (see ADR-012).
    index("document_chunks_search_vector_idx").using("gin", t.searchVector),
    index("document_chunks_embedding_idx").using("hnsw", t.embedding.op("vector_cosine_ops")),
    foreignKey({
      name: "document_chunks_document_same_workspace_fk",
      columns: [t.documentId, t.workspaceId, t.organizationId],
      foreignColumns: [documents.id, documents.workspaceId, documents.organizationId],
    }).onDelete("cascade"),
  ],
);

/* ───────────── chunk_row_vectors ───────────── */
// A passage holding several rows of a table is about several subjects, and one vector for all
// of them is near none. So each row has its own, leading to the same passage (ADR-063). The
// first row's is the passage's own `embedding`; the others are here.
export const chunkRowVectors = pgTable(
  "chunk_row_vectors",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    chunkId: uuid("chunk_id")
      .notNull()
      .references(() => documentChunks.id, { onDelete: "cascade" }),
    embedding: vector("embedding", { dimensions: EMBEDDING_DIMENSIONS }).notNull(),
  },
  (t) => [
    index("chunk_row_vectors_chunk_id_idx").on(t.chunkId),
    index("chunk_row_vectors_embedding_idx").using("hnsw", t.embedding.op("vector_cosine_ops")),
  ],
);

/* ───────────── file_deletions ───────────── */
// Files whose rows are gone, waiting to be removed from storage (ADR-049). Written in the
// same transaction that deletes the rows, so a crash between the two can't leave a file
// behind for good: the worker removes them and retries what fails. Keys only, no org id:
// nothing here says whose the file was once the row is gone.
export const fileDeletions = pgTable(
  "file_deletions",
  {
    storageKey: text("storage_key").primaryKey(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("file_deletions_due_idx").on(t.nextAttemptAt)],
);
