import { sql } from "drizzle-orm";
import { index, integer, pgEnum, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/* ───────────── email_outbox ───────────── */
// Every email Atlas sends, written in the same transaction as the change it is about
// (ADR-036). If the change rolls back, so does the email; if it commits, the email is
// sent, by the worker, however long the mail server is away. Postgres is the record of
// what was sent; nothing about email lives in Redis.
//
// The body can hold a secret (an invitation link), so it is cleared once the email is
// sent or given up on. What stays is who, what kind, when, and how it went.
export const emailStatus = pgEnum("email_status", ["pending", "sending", "sent", "failed"]);

export const emailOutbox = pgTable(
  "email_outbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Null for an account email that belongs to no organization (a password reset).
    organizationId: uuid("organization_id"),
    kind: text("kind").notNull(), // e.g. invitation
    toAddress: text("to_address").notNull(),
    subject: text("subject").notNull(),
    textBody: text("text_body"),
    htmlBody: text("html_body"),
    status: emailStatus("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    // When it may be tried (again): now, or after a backoff.
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    // While sending: when a worker's claim runs out, so a crashed worker's email is retried.
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
  },
  (t) => [
    // What the worker looks for: work that is due. Sent and failed rows are left out.
    index("email_outbox_due_idx")
      .on(t.nextAttemptAt)
      .where(sql`${t.status} IN ('pending', 'sending')`),
    index("email_outbox_org_created_idx").on(t.organizationId, t.createdAt.desc()),
  ],
);

export type OutboxEmail = typeof emailOutbox.$inferSelect;

/* ───────────── email_suppressions ───────────── */
// Addresses Atlas no longer mails (ADR-054): a permanent bounce (the address doesn't exist)
// or a complaint (the recipient marked it as spam), as Amazon SES reported it. Sending to them
// again is what gets an SES account suspended. Lowercase, as every address Atlas stores.
export const suppressionReason = pgEnum("email_suppression_reason", ["bounce", "complaint"]);

export const emailSuppressions = pgTable("email_suppressions", {
  address: text("address").primaryKey(),
  reason: suppressionReason("reason").notNull(),
  // What the receiving server said ("550 5.1.1 user unknown"), or the complaint's type.
  detail: text("detail"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
