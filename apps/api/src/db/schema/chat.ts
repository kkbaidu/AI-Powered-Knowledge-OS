import { foreignKey, index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { Grounding } from "../../chat/grounding.js";
import type { Calculation } from "../../tables/query.js";
import { documentChunks } from "./documents.js";
import { organizationMembers, timestamps } from "./identity.js";
import { workspaces } from "./workspaces.js";

export const messageRole = pgEnum("message_role", ["user", "assistant"]);
// interrupted: the person left before the answer finished. failed: the model errored.
export const messageStatus = pgEnum("message_status", ["complete", "interrupted", "failed"]);

/* ───────────── conversations ───────────── */
// Private to the person who started it. Searches what they can see when they ask, not
// what they could see when the conversation began.
export const conversations = pgTable(
  "conversations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    userId: uuid("user_id").notNull(),
    // null: all workspaces the person can see
    workspaceId: uuid("workspace_id"),
    title: text("title").notNull(),
    ...timestamps,
  },
  (t) => [
    index("conversations_org_user_updated_idx").on(t.organizationId, t.userId, t.updatedAt),
    index("conversations_workspace_id_idx").on(t.workspaceId),
    // Leaving the organization deletes your conversations there (see workspace_members).
    foreignKey({
      name: "conversations_org_member_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [organizationMembers.organizationId, organizationMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "conversations_workspace_same_org_fk",
      columns: [t.workspaceId, t.organizationId],
      foreignColumns: [workspaces.id, workspaces.organizationId],
    }).onDelete("cascade"),
  ],
);

/* ───────────── messages ───────────── */
export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    role: messageRole("role").notNull(),
    content: text("content").notNull(),
    status: messageStatus("status").notNull().default("complete"),
    // For answers: which model wrote it and what it cost, for spend tracking later.
    model: text("model"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    // For complete answers: how each sentence held up against its sources (ADR-041). Null
    // for questions, unfinished answers, and answers written before the check existed.
    grounding: jsonb("grounding").$type<Grounding>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("messages_conversation_created_idx").on(t.conversationId, t.createdAt)],
);

/* ───────────── citations ───────────── */
// An answer's [1], [2]... and the chunk each one points to.
export const citations = pgTable(
  "citations",
  {
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    number: integer("number").notNull(),
    // SET NULL: deleting a document must remove its text, so citations keep no copy of it
    // and show as unavailable instead.
    chunkId: uuid("chunk_id").references(() => documentChunks.id, { onDelete: "set null" }),
  },
  (t) => [primaryKey({ columns: [t.messageId, t.number] }), index("citations_chunk_id_idx").on(t.chunkId)],
);

/* ───────────── calculations ───────────── */
// A citation can point at something Atlas worked out from a spreadsheet instead of a
// passage (ADR-062). It quotes rows, so unlike the citation it is deleted with them.
export const calculations = pgTable(
  "calculations",
  {
    messageId: uuid("message_id").notNull(),
    number: integer("number").notNull(),
    chunkId: uuid("chunk_id")
      .notNull()
      .references(() => documentChunks.id, { onDelete: "cascade" }),
    calculation: jsonb("calculation").$type<Calculation>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.messageId, t.number] }),
    index("calculations_chunk_id_idx").on(t.chunkId),
    foreignKey({
      name: "calculations_citation_fk",
      columns: [t.messageId, t.number],
      foreignColumns: [citations.messageId, citations.number],
    }).onDelete("cascade"),
  ],
);
