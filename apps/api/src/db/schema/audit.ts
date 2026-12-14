import { sql } from "drizzle-orm";
import { bigint, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

/* ───────────── audit_events ───────────── */
// Who did what, written in the same transaction as the change (ADR-025). Append-only: a
// trigger refuses UPDATE and DELETE (migration 0013), and each event carries the hash of
// the one before it in its chain, so an edit made around the trigger can be detected.
//
// No foreign keys, on purpose: the record outlives the people and organizations it
// mentions, and a cascading delete would be refused by the trigger anyway.
export const auditEvents = pgTable(
  "audit_events",
  {
    id: uuid("id").primaryKey(),
    // The organization's id, or user:<id> for one person's account events (sign-ins).
    chain: text("chain").notNull(),
    // 1, 2, 3... within the chain: a gap means an event was removed.
    seq: bigint("seq", { mode: "number" }).notNull(),
    organizationId: uuid("organization_id"),
    // Milliseconds, as JavaScript has them: the hash is computed before the row is stored
    // and checked after it is read back, so both must see the same instant.
    occurredAt: timestamp("occurred_at", { withTimezone: true, precision: 3 }).notNull(),
    // Null when nobody is signed in (a failed sign-in for an unknown address).
    actorUserId: uuid("actor_user_id"),
    action: text("action").notNull(), // e.g. member.role_changed
    targetType: text("target_type"),
    targetId: text("target_id"),
    // What changed, never secrets or document text: names, roles, sizes.
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    ip: text("ip"),
    requestId: text("request_id"),
    prevHash: text("prev_hash"),
    hash: text("hash").notNull(),
  },
  (t) => [
    uniqueIndex("audit_events_chain_seq_uq").on(t.chain, t.seq),
    // The admin view: an organization's events, newest first.
    index("audit_events_org_occurred_idx").on(t.organizationId, t.occurredAt.desc()),
  ],
);

export type AuditEvent = typeof auditEvents.$inferSelect;
