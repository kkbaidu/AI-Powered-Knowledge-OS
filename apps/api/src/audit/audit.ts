import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, lt, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbExecutor, Transaction } from "../db/client.js";
import { auditEvents, users, type AuditEvent } from "../db/schema/index.js";
import { currentRequestOrigin } from "./context.js";

// Every kind of event, so a typo is a type error, not a row nobody can find (ADR-025).
export const AUDIT_ACTIONS = [
  "auth.signed_in",
  "auth.sign_in_failed",
  "auth.signed_out_everywhere",
  "auth.email_verified",
  "auth.password_reset_requested",
  "auth.password_reset",
  "auth.oauth_linked",
  "account.deleted",
  "account.exported",
  "organization.created",
  "organization.updated",
  "organization.deleted",
  "organization.ownership_transferred",
  "invitation.created",
  "invitation.revoked",
  "invitation.accepted",
  "member.role_changed",
  "member.removed",
  "member.left",
  "workspace.created",
  "workspace.updated",
  "workspace.member_added",
  "workspace.member_removed",
  "document.uploaded",
  "document.deleted",
  "document.reprocessed",
  "agent.created",
  "agent.updated",
  "agent.deleted",
  "agent.trigger_enabled",
  "agent.trigger_disabled",
  "agent.action_approved",
  "agent.action_declined",
  "drive.connected",
  "drive.folder_chosen",
  "drive.disconnected",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export interface AuditEventInput {
  // null: about one person's account (sign-ins), with that person as the target.
  organizationId: string | null;
  actorId: string | null; // null when nobody is signed in (a failed sign-in)
  action: AuditAction;
  target?: { type: string; id: string };
  metadata?: Record<string, unknown>;
}

// First key of the two-key advisory lock: keeps these locks apart from any other use.
const LOCK_NAMESPACE = 0x41554454; // "AUDT"

// One chain per organization, and one per person for their account's events. Per person,
// not one shared chain: every sign-in in the system would otherwise wait for one lock.
export function chainOf(input: Pick<AuditEventInput, "organizationId" | "target">): string {
  if (input.organizationId) return input.organizationId;
  if (input.target?.type === "user") return `user:${input.target.id}`;
  throw new Error("An audit event needs an organization, or a user as its target");
}

// JSON with keys sorted at every level: Postgres's jsonb does not keep key order, so the
// metadata read back must serialise exactly as it did when it was hashed.
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

type Hashed = Pick<
  AuditEvent,
  | "id" | "chain" | "seq" | "organizationId" | "occurredAt" | "actorUserId" | "action"
  | "targetType" | "targetId" | "metadata" | "ip" | "requestId" | "prevHash"
>;

// SHA-256 over every field and the previous event's hash. Changing any field of any event
// changes its hash, which no longer matches the prev_hash stored in the next one.
export function eventHash(e: Hashed): string {
  const fields = [
    e.id, e.chain, e.seq, e.organizationId, e.occurredAt.toISOString(), e.actorUserId,
    e.action, e.targetType, e.targetId, e.metadata, e.ip, e.requestId, e.prevHash,
  ];
  return createHash("sha256").update(stableStringify(fields)).digest("hex");
}

// Writes one event inside the caller's transaction, so the change and its record are saved
// together or not at all. Takes a Transaction, not any executor: the chain lock below is
// held until commit, which only means something inside a transaction.
export async function recordAudit(tx: Transaction, input: AuditEventInput): Promise<void> {
  const chain = chainOf(input);
  // One writer per chain at a time, so two events never claim the same place. Waits only
  // for other audited changes in the same organization, and only until they commit.
  await tx.execute(sql`select pg_advisory_xact_lock(${LOCK_NAMESPACE}, hashtext(${chain}))`);
  const [last] = await tx
    .select({ seq: auditEvents.seq, hash: auditEvents.hash })
    .from(auditEvents)
    .where(eq(auditEvents.chain, chain))
    .orderBy(desc(auditEvents.seq))
    .limit(1);

  const { ip, requestId } = currentRequestOrigin();
  const event: Hashed = {
    id: randomUUID(),
    chain,
    seq: (last?.seq ?? 0) + 1,
    organizationId: input.organizationId,
    occurredAt: new Date(),
    actorUserId: input.actorId,
    action: input.action,
    targetType: input.target?.type ?? null,
    targetId: input.target?.id ?? null,
    metadata: input.metadata ?? {},
    ip,
    requestId,
    prevHash: last?.hash ?? null,
  };
  await tx.insert(auditEvents).values({ ...event, hash: eventHash(event) });
}

export type ChainCheck =
  | { valid: true; events: number }
  | { valid: false; events: number; brokenAt: number; reason: "edited" | "missing" | "relinked" };

// Recomputes the chain from the start. Finds an event that was changed, removed from the
// middle, or put back with a recomputed hash but the old link. Cannot see events removed
// from the end: that needs the latest hash kept somewhere else (ADR-025).
export async function verifyChain(db: DbExecutor, chain: string): Promise<ChainCheck> {
  let expectedSeq = 1;
  let prevHash: string | null = null;
  for (;;) {
    const batch = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.chain, chain), gt(auditEvents.seq, expectedSeq - 1)))
      .orderBy(asc(auditEvents.seq))
      .limit(1000);
    for (const e of batch) {
      const events = expectedSeq - 1;
      if (e.seq !== expectedSeq) return { valid: false, events, brokenAt: expectedSeq, reason: "missing" };
      if (e.prevHash !== prevHash) return { valid: false, events, brokenAt: e.seq, reason: "relinked" };
      if (eventHash(e) !== e.hash) return { valid: false, events, brokenAt: e.seq, reason: "edited" };
      prevHash = e.hash;
      expectedSeq++;
    }
    if (batch.length < 1000) return { valid: true, events: expectedSeq - 1 };
  }
}

export interface AuditQuery {
  before?: number; // seq: everything older than this
  limit: number;
  action?: string; // exact, or a prefix ending in "." such as "member."
  actorId?: string;
}

interface Person {
  id: string;
  email: string | null; // null: the account no longer exists
  displayName: string | null;
}

export interface PublicAuditEvent {
  id: string;
  seq: number;
  occurredAt: Date;
  action: string;
  actor: Person | null;
  // The person the change was about (a member whose role changed, someone added to a
  // workspace), looked up now, so the list can name them.
  subject: Person | null;
  target: { type: string; id: string } | null;
  metadata: Record<string, unknown>;
  ip: string | null;
}

// An organization's events, newest first, a page at a time (keyset on seq, so a page is
// stable while new events arrive).
export async function listAuditEvents(
  db: DbExecutor,
  organizationId: string,
  q: AuditQuery,
): Promise<PublicAuditEvent[]> {
  const conditions = [eq(auditEvents.chain, organizationId)];
  if (q.before) conditions.push(lt(auditEvents.seq, q.before));
  if (q.actorId) conditions.push(eq(auditEvents.actorUserId, q.actorId));
  if (q.action) {
    conditions.push(
      q.action.endsWith(".")
        ? sql`starts_with(${auditEvents.action}, ${q.action})`
        : eq(auditEvents.action, q.action),
    );
  }
  const subjects = alias(users, "subjects");
  const subjectId = sql<string | null>`case when ${auditEvents.targetType} = 'user' then ${auditEvents.targetId} else ${auditEvents.metadata}->>'userId' end`;
  const rows = await db
    .select({
      event: auditEvents,
      email: users.email,
      displayName: users.displayName,
      subjectId,
      subjectEmail: subjects.email,
      subjectName: subjects.displayName,
    })
    .from(auditEvents)
    .leftJoin(users, eq(users.id, auditEvents.actorUserId))
    .leftJoin(subjects, sql`${subjects.id}::text = ${subjectId}`)
    .where(and(...conditions))
    .orderBy(desc(auditEvents.seq))
    .limit(q.limit);

  return rows.map(({ event: e, email, displayName, subjectId: sid, subjectEmail, subjectName }) => ({
    id: e.id,
    seq: e.seq,
    occurredAt: e.occurredAt,
    action: e.action,
    actor: e.actorUserId ? { id: e.actorUserId, email, displayName } : null,
    subject: sid ? { id: sid, email: subjectEmail, displayName: subjectName } : null,
    target: e.targetType && e.targetId ? { type: e.targetType, id: e.targetId } : null,
    metadata: e.metadata,
    ip: e.ip,
  }));
}
