import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Database, DbExecutor } from "../db/client.js";
import { dateExtractions, documentChunks, proposedEvents } from "../db/schema/index.js";
import type { DateReading } from "./readDates.js";

export type DateExtraction = typeof dateExtractions.$inferSelect;
export type ProposedEvent = typeof proposedEvents.$inferSelect;

export const MAX_ATTEMPTS = 3;
const RETRY_AFTER_MS = 60_000; // a failed try waits this long before the next
const LEASE_MS = 10 * 60_000; // a reading this old was cut off (its worker stopped)

// Asks for a reading, or a new one: back to the queue, the earlier attempts forgotten. Its
// events stay until the new reading replaces them.
export async function requestExtraction(
  executor: DbExecutor,
  values: { organizationId: string; workspaceId: string; documentId: string; userId: string; timeZone: string },
): Promise<DateExtraction> {
  const [row] = await executor
    .insert(dateExtractions)
    .values(values)
    .onConflictDoUpdate({
      target: [dateExtractions.documentId, dateExtractions.userId],
      set: { status: "queued", failureReason: null, attempts: 0, startedAt: null, timeZone: values.timeZone, updatedAt: new Date() },
    })
    .returning();
  return row!;
}

export async function findExtraction(executor: DbExecutor, documentId: string, userId: string): Promise<DateExtraction | null> {
  const [row] = await executor
    .select()
    .from(dateExtractions)
    .where(and(eq(dateExtractions.documentId, documentId), eq(dateExtractions.userId, userId)));
  return row ?? null;
}

export function listEvents(executor: DbExecutor, extractionId: string): Promise<ProposedEvent[]> {
  return executor
    .select()
    .from(proposedEvents)
    .where(eq(proposedEvents.extractionId, extractionId))
    .orderBy(asc(proposedEvents.position));
}

// Takes one reading that is due: queued (and not waiting out a failed try), or cut off.
// `forUser` limits it to one person's readings: for tests, which share the database.
export async function claimDueExtraction(executor: DbExecutor, now = new Date(), forUser?: string): Promise<DateExtraction | null> {
  const retryBefore = new Date(now.getTime() - RETRY_AFTER_MS);
  const staleBefore = new Date(now.getTime() - LEASE_MS);
  const rows = await executor.execute<{ id: string }>(sql`
    update ${dateExtractions} set status = 'reading', started_at = ${now}, attempts = attempts + 1, updated_at = ${now}
    where id = (
      select id from ${dateExtractions}
      where ((status = 'queued' and (started_at is null or started_at < ${retryBefore}))
         or (status = 'reading' and started_at < ${staleBefore}))
        ${forUser ? sql`and user_id = ${forUser}` : sql``}
      order by updated_at asc
      limit 1
      for update skip locked
    )
    returning id`);
  const id = rows.rows[0]?.id;
  if (!id) return null;
  const [row] = await executor.select().from(dateExtractions).where(eq(dateExtractions.id, id));
  return row ?? null;
}

// The claim, as a token: someone asking again meanwhile resets it, and this attempt's
// result is then thrown away rather than saved over the newer request.
function stillClaimed(claimed: DateExtraction) {
  return and(
    eq(dateExtractions.id, claimed.id),
    eq(dateExtractions.status, "reading"),
    eq(dateExtractions.attempts, claimed.attempts),
    eq(dateExtractions.startedAt, claimed.startedAt!),
  );
}

export function documentPassages(executor: DbExecutor, documentId: string) {
  return executor
    .select({ chunkId: documentChunks.id, text: documentChunks.content })
    .from(documentChunks)
    .where(and(eq(documentChunks.documentId, documentId), isNull(documentChunks.replacedAt)))
    .orderBy(asc(documentChunks.position));
}

// Replaces the events with a new reading. False: the claim was lost, nothing saved.
export async function saveReading(db: Database, claimed: DateExtraction, reading: DateReading, model: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [kept] = await tx
      .update(dateExtractions)
      .set({
        status: "ready",
        startedAt: null,
        dropped: reading.dropped,
        model,
        // What the document says, unless it says nothing: then what the person set stays.
        termStart: reading.term.start ?? sql`${dateExtractions.termStart}`,
        termEnd: reading.term.end ?? sql`${dateExtractions.termEnd}`,
        updatedAt: new Date(),
      })
      .where(stillClaimed(claimed))
      .returning({ id: dateExtractions.id });
    if (!kept) return false;
    await tx.delete(proposedEvents).where(eq(proposedEvents.extractionId, claimed.id));
    if (reading.events.length > 0) {
      await tx.insert(proposedEvents).values(reading.events.map((event, position) => ({ ...event, extractionId: claimed.id, position })));
    }
    return true;
  });
}

// A try that failed: again after a wait, or for good once the attempts are used up.
export async function failAttempt(executor: DbExecutor, claimed: DateExtraction, reason: "too_long" | "processing_error" | null): Promise<void> {
  const final = reason ?? (claimed.attempts >= MAX_ATTEMPTS ? "processing_error" : null);
  await executor
    .update(dateExtractions)
    .set(
      final
        ? { status: "failed", failureReason: final, startedAt: null, updatedAt: new Date() }
        : { status: "queued", startedAt: new Date(), updatedAt: new Date() }, // started_at: when it may run again, less RETRY_AFTER
    )
    .where(stillClaimed(claimed));
}

export async function updateEvent(executor: DbExecutor, extractionId: string, eventId: string, values: Partial<ProposedEvent>) {
  const [row] = await executor
    .update(proposedEvents)
    .set({ ...values, updatedAt: new Date() })
    .where(and(eq(proposedEvents.id, eventId), eq(proposedEvents.extractionId, extractionId)))
    .returning();
  return row ?? null;
}

export async function setEventStatuses(executor: DbExecutor, extractionId: string, ids: string[], status: ProposedEvent["status"]) {
  if (ids.length === 0) return 0;
  const rows = await executor
    .update(proposedEvents)
    .set({ status, updatedAt: new Date() })
    .where(and(eq(proposedEvents.extractionId, extractionId), inArray(proposedEvents.id, ids)))
    .returning({ id: proposedEvents.id });
  return rows.length;
}

export async function setTerm(executor: DbExecutor, extractionId: string, term: { termStart: string | null; termEnd: string | null }) {
  const [row] = await executor
    .update(dateExtractions)
    .set({ ...term, updatedAt: new Date() })
    .where(eq(dateExtractions.id, extractionId))
    .returning();
  return row!;
}
