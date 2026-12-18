import type { Document } from "../documents/documents.repository.js";
import type { DbExecutor } from "../db/client.js";
import { BusinessRuleError, ValidationError } from "../types/errors.js";
import { findExtraction, listEvents, requestExtraction, type DateExtraction, type ProposedEvent } from "./dates.repository.js";

export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return value.length <= 64;
  } catch {
    return false;
  }
}

// Asks the worker to read the document's dates for this person (ADR-057).
export async function requestDates(executor: DbExecutor, document: Document, userId: string, timeZone: string): Promise<DateExtraction> {
  if (!isTimeZone(timeZone)) throw new ValidationError("Unknown time zone", undefined, "INVALID_TIME_ZONE");
  if (document.status !== "ready") {
    throw new BusinessRuleError("Dates can be read once the document is ready.", "DOCUMENT_NOT_READY");
  }
  return requestExtraction(executor, {
    organizationId: document.organizationId,
    workspaceId: document.workspaceId,
    documentId: document.id,
    userId,
    timeZone,
  });
}

const hhmm = (time: string | null) => time?.slice(0, 5) ?? null;

export function toPublicEvent(event: ProposedEvent) {
  return {
    id: event.id,
    title: event.title,
    date: event.date,
    weekday: event.weekday,
    repeatsWeekly: event.repeatsWeekly,
    endDate: event.endDate,
    startTime: hhmm(event.startTime),
    endTime: hhmm(event.endTime),
    location: event.location,
    chunkId: event.chunkId,
    quote: event.quote,
    confidence: event.confidence,
    status: event.status,
  };
}

export function toPublicExtraction(extraction: DateExtraction) {
  return {
    id: extraction.id,
    status: extraction.status,
    failureReason: extraction.failureReason,
    timeZone: extraction.timeZone,
    termStart: extraction.termStart,
    termEnd: extraction.termEnd,
    dropped: extraction.dropped,
    // In Google Calendar, and when it was last sent there (ADR-058).
    googleCalendar: extraction.googleCalendarId ? { account: extraction.googleCalendarAccount, syncedAt: extraction.googleSyncedAt?.toISOString() ?? null } : null,
    updatedAt: extraction.updatedAt.toISOString(),
  };
}

export async function datesOf(executor: DbExecutor, documentId: string, userId: string) {
  const extraction = await findExtraction(executor, documentId, userId);
  if (!extraction) return { extraction: null, events: [] };
  return { extraction: toPublicExtraction(extraction), events: (await listEvents(executor, extraction.id)).map(toPublicEvent) };
}
