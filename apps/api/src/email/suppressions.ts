import { inArray, sql } from "drizzle-orm";
import type { DbExecutor } from "../db/client.js";
import { emailSuppressions } from "../db/schema/index.js";

export type SuppressionReason = "bounce" | "complaint";

export interface Suppression {
  address: string;
  reason: SuppressionReason;
  detail: string | null;
}

interface Recipient {
  emailAddress?: unknown;
  diagnosticCode?: unknown;
}

const text = (v: unknown, max = 300) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const recipients = (v: unknown): Recipient[] => (Array.isArray(v) ? (v as Recipient[]) : []);

// The addresses one SES event says Atlas must stop mailing (ADR-054). SES publishes events
// from a configuration set with `eventType`; identity notifications use `notificationType`
// for the same shapes, so both are read. Only a permanent bounce suppresses: a transient one
// (a full mailbox, a server briefly away) is SES's to retry. Anything else is ignored.
export function suppressionsFromEvent(event: unknown): Suppression[] {
  if (!event || typeof event !== "object") return [];
  const e = event as Record<string, unknown>;
  const type = e.eventType ?? e.notificationType;

  if (type === "Bounce") {
    const bounce = (e.bounce ?? {}) as Record<string, unknown>;
    if (bounce.bounceType !== "Permanent") return [];
    return recipients(bounce.bouncedRecipients).flatMap((r) => {
      const address = text(r.emailAddress)?.toLowerCase();
      return address ? [{ address, reason: "bounce" as const, detail: text(r.diagnosticCode) ?? text(bounce.bounceSubType) }] : [];
    });
  }
  if (type === "Complaint") {
    const complaint = (e.complaint ?? {}) as Record<string, unknown>;
    return recipients(complaint.complainedRecipients).flatMap((r) => {
      const address = text(r.emailAddress)?.toLowerCase();
      return address ? [{ address, reason: "complaint" as const, detail: text(complaint.complaintFeedbackType) }] : [];
    });
  }
  return [];
}

// Saves them. A complaint outranks a bounce: an address that both bounced and complained
// stays a complaint. Saving the same event twice changes nothing (SQS delivers at least once).
export async function recordSuppressions(executor: DbExecutor, list: Suppression[]): Promise<void> {
  if (list.length === 0) return;
  // One row per address, or Postgres refuses an upsert that touches a row twice.
  const byAddress = new Map<string, Suppression>();
  for (const s of list) {
    const seen = byAddress.get(s.address);
    if (!seen || (seen.reason === "bounce" && s.reason === "complaint")) byAddress.set(s.address, s);
  }
  await executor
    .insert(emailSuppressions)
    .values([...byAddress.values()])
    .onConflictDoUpdate({
      target: emailSuppressions.address,
      set: {
        reason: sql`case when ${emailSuppressions.reason} = 'complaint' then ${emailSuppressions.reason} else excluded.reason end`,
        detail: sql`case when ${emailSuppressions.reason} = 'complaint' and excluded.reason = 'bounce' then ${emailSuppressions.detail} else excluded.detail end`,
        updatedAt: sql`now()`,
      },
    });
}

// Which of these addresses Atlas must not mail, and why.
export async function suppressedAmong(executor: DbExecutor, addresses: string[]): Promise<Map<string, SuppressionReason>> {
  const lower = [...new Set(addresses.map((a) => a.toLowerCase()))];
  if (lower.length === 0) return new Map();
  const rows = await executor
    .select({ address: emailSuppressions.address, reason: emailSuppressions.reason })
    .from(emailSuppressions)
    .where(inArray(emailSuppressions.address, lower));
  return new Map(rows.map((r) => [r.address, r.reason]));
}
