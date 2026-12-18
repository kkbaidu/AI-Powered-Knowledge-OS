import type { DateReader } from "../ai/geminiDates.js";
import type { Database } from "../db/client.js";
import { documents } from "../db/schema/index.js";
import { eq } from "drizzle-orm";
import { logger } from "../logger.js";
import { claimDueExtraction, documentPassages, failAttempt, saveReading } from "./dates.repository.js";
import { readDates, TooLongError } from "./readDates.js";

// The day it is where the person is, which is what "a date with no year" is read against.
export function todayIn(timeZone: string, now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

// One due reading, if there is one (ADR-057). Run by the worker every few seconds. True: it did one.
export async function runDueExtraction({ db, reader, forUser }: { db: Database; reader: DateReader; forUser?: string }): Promise<boolean> {
  const claimed = await claimDueExtraction(db, new Date(), forUser);
  if (!claimed) return false;
  const log = logger.child({ extractionId: claimed.id, documentId: claimed.documentId, attempt: claimed.attempts });
  try {
    const [document] = await db.select({ name: documents.name, status: documents.status }).from(documents).where(eq(documents.id, claimed.documentId));
    // Being processed again: its passages are about to change. Try once it's ready.
    if (document?.status !== "ready") throw new Error(`document is ${document?.status ?? "gone"}`);
    const passages = await documentPassages(db, claimed.documentId);
    const reading = await readDates(reader, passages, {
      documentName: document.name,
      today: todayIn(claimed.timeZone),
      timeZone: claimed.timeZone,
    });
    const saved = await saveReading(db, claimed, reading, reader.model);
    log.info({ events: reading.events.length, dropped: reading.dropped, saved }, "Dates read");
  } catch (err) {
    if (err instanceof TooLongError) {
      log.warn("Document too long to read dates from");
      await failAttempt(db, claimed, "too_long");
    } else {
      log.error({ err }, "Reading dates failed");
      await failAttempt(db, claimed, null);
    }
  }
  return true;
}
