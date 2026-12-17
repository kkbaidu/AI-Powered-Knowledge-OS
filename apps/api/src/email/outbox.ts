import { and, eq, inArray, lte, or, sql } from "drizzle-orm";
import type { Database, DbExecutor } from "../db/client.js";
import { emailOutbox, type OutboxEmail } from "../db/schema/index.js";
import type { Mailer } from "./mailer.js";
import { suppressedAmong } from "./suppressions.js";

// The transactional outbox (ADR-036). queueEmail writes the email in the caller's
// transaction; deliverDue, run by the worker every few seconds, sends what is due.
//
// Delivery is at least once: a worker that sends and then dies before recording it leaves
// the email to be sent again when its claim runs out. Mail servers accept a duplicate; a
// lost invitation would mean a person who can never join.

export const MAX_ATTEMPTS = 6;
// How long a worker may take to send a claimed email before another may try.
export const CLAIM_MS = 2 * 60_000;
const BATCH = 10;

export interface EmailToQueue {
  organizationId: string | null;
  kind: string;
  to: string;
  subject: string;
  text: string;
  html: string;
}

export async function queueEmail(tx: DbExecutor, email: EmailToQueue): Promise<string> {
  const [row] = await tx
    .insert(emailOutbox)
    .values({
      organizationId: email.organizationId,
      kind: email.kind,
      toAddress: email.to,
      subject: email.subject,
      textBody: email.text,
      htmlBody: email.html,
    })
    .returning({ id: emailOutbox.id });
  return row!.id;
}

// 1, 2, 4, 8, 16 minutes: about half an hour of retries before giving up.
export function retryDelayMs(attempts: number): number {
  return 60_000 * 2 ** (attempts - 1);
}

// Takes up to BATCH due emails for this worker. SKIP LOCKED: two workers claiming at the
// same moment get different rows instead of waiting for each other or sending one twice.
// A row stuck in "sending" past its claim (its worker died) is due again.
export async function claimDue(db: Database, now: Date): Promise<OutboxEmail[]> {
  return db.transaction(async (tx) => {
    const due = await tx
      .select({ id: emailOutbox.id })
      .from(emailOutbox)
      .where(
        or(
          and(eq(emailOutbox.status, "pending"), lte(emailOutbox.nextAttemptAt, now)),
          and(eq(emailOutbox.status, "sending"), lte(emailOutbox.lockedUntil, now)),
        ),
      )
      .orderBy(emailOutbox.nextAttemptAt)
      .limit(BATCH)
      .for("update", { skipLocked: true });
    if (due.length === 0) return [];
    return tx
      .update(emailOutbox)
      .set({
        status: "sending",
        attempts: sql`${emailOutbox.attempts} + 1`,
        lockedUntil: new Date(now.getTime() + CLAIM_MS),
      })
      .where(inArray(emailOutbox.id, due.map((d) => d.id)))
      .returning();
  });
}

// Sent or given up: the body goes, because it may hold a link that works as a password.
const clearedBody = { textBody: null, htmlBody: null, lockedUntil: null };

export interface DeliveryResult {
  sent: number;
  retrying: number;
  failed: number;
  // Not sent: the address bounced for good or complained before (ADR-054).
  suppressed: number;
}

export async function deliverDue(db: Database, mailer: Mailer, now = new Date()): Promise<DeliveryResult> {
  const result: DeliveryResult = { sent: 0, retrying: 0, failed: 0, suppressed: 0 };
  const due = await claimDue(db, now);
  const suppressed = await suppressedAmong(db, due.map((e) => e.toAddress));
  for (const email of due) {
    // Mailing an address that bounced or complained again is what gets an SES account
    // suspended. Recorded as failed, with the reason, and never handed to the mail service.
    const reason = suppressed.get(email.toAddress.toLowerCase());
    if (reason) {
      const lastError = reason === "complaint" ? "Not sent: the recipient marked earlier email as spam" : "Not sent: this address bounced";
      await db.update(emailOutbox).set({ status: "failed", lastError, ...clearedBody }).where(eq(emailOutbox.id, email.id));
      result.suppressed++;
      continue;
    }
    try {
      await mailer.send({ to: email.toAddress, subject: email.subject, text: email.textBody ?? "", html: email.htmlBody ?? "" });
      await db
        .update(emailOutbox)
        .set({ status: "sent", sentAt: new Date(), lastError: null, ...clearedBody })
        .where(eq(emailOutbox.id, email.id));
      result.sent++;
    } catch (err) {
      const lastError = (err as Error).message.slice(0, 500);
      if (email.attempts >= MAX_ATTEMPTS) {
        await db.update(emailOutbox).set({ status: "failed", lastError, ...clearedBody }).where(eq(emailOutbox.id, email.id));
        result.failed++;
      } else {
        await db
          .update(emailOutbox)
          .set({
            status: "pending",
            lastError,
            lockedUntil: null,
            nextAttemptAt: new Date(now.getTime() + retryDelayMs(email.attempts)),
          })
          .where(eq(emailOutbox.id, email.id));
        result.retrying++;
      }
    }
  }
  return result;
}
