import { and, eq, isNull, lt, or } from "drizzle-orm";
import { CalendarError, type GoogleCalendar, type GoogleEvent } from "../connectors/googleCalendar.js";
import { GoogleAccessRevoked } from "../connectors/googleOAuth.js";
import type { Database } from "../db/client.js";
import { calendarConnections, dateExtractions } from "../db/schema/index.js";
import type { SecretBox } from "../infra/secretBox.js";
import { AppError, BusinessRuleError } from "../types/errors.js";
import { planEvents, type PlannedEvent } from "./calendar.js";
import type { DateExtraction, ProposedEvent } from "./dates.repository.js";

// Approved events into Google Calendar (ADR-058). Each document gets a calendar of its own,
// made by Atlas, and sending makes that calendar match the approved events: new ones added,
// changed ones replaced, unticked ones removed. Sending twice changes nothing the second time.

export const REFRESH_TOKEN_CONTEXT = "calendar.refresh";
export const MAX_GOOGLE_EVENTS = 300;
const SEND_LEASE_MS = 5 * 60_000;
const PARALLEL = 4;

export interface CalendarDeps {
  google: GoogleCalendar;
  secrets: SecretBox;
}

// Atlas's id for an event in Google: the event's UUID without dashes. Google wants 5–1024
// characters from a–v and 0–9, which hex is.
export const googleEventId = (eventId: string) => eventId.replaceAll("-", "");
// Only events with ids like that are Atlas's to remove: anything the person adds to the
// calendar by hand is left alone.
const isAtlasEvent = (id: string) => /^[0-9a-f]{32}$/.test(id);

export function toGoogleEvent(planned: PlannedEvent, timeZone: string): GoogleEvent {
  const { event, start, end, rrule, description } = planned;
  // Times are HH:MM or, from the database, HH:MM:SS.
  const at = (date: string, time: string) => ({ dateTime: `${date}T${time.slice(0, 5)}:00`, timeZone });
  const nextDay = new Date(`${end.date}T00:00:00Z`);
  nextDay.setUTCDate(nextDay.getUTCDate() + 1);
  return {
    id: googleEventId(event.id),
    summary: event.title,
    ...(event.location ? { location: event.location } : {}),
    description,
    // All-day events end the day after their last day, as in the calendar file.
    start: event.startTime ? at(start, event.startTime) : { date: start },
    end: end.time ? at(end.date, end.time) : { date: nextDay.toISOString().slice(0, 10) },
    ...(rrule ? { recurrence: [rrule] } : {}),
  };
}

// Runs `work` on every item, a few at a time.
async function inParallel<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
      while (next < items.length) await work(items[next++]!);
    }),
  );
}

export function calendarProblem(err: unknown): unknown {
  if (!(err instanceof CalendarError)) return err;
  if (err.code === "calendar_api_disabled") {
    return new AppError({
      code: "CALENDAR_API_DISABLED",
      message: "The Google Calendar API is turned off for this server. Whoever runs Atlas needs to enable it in Google Cloud.",
      statusCode: 503,
    });
  }
  if (err.code === "calendar_rate_limited") {
    return new AppError({ code: "CALENDAR_BUSY", message: "Google Calendar asked Atlas to slow down. Try again in a minute.", statusCode: 503 });
  }
  return new AppError({ code: "CALENDAR_UNAVAILABLE", message: "Google Calendar didn't answer. Try again shortly.", statusCode: 502 });
}

export async function sendToGoogle(
  { db, calendar }: { db: Database; calendar: CalendarDeps },
  extraction: DateExtraction,
  events: ProposedEvent[],
  documentName: string,
): Promise<{ calendarId: string; sent: number; removed: number }> {
  const [connection] = await db.select().from(calendarConnections).where(eq(calendarConnections.userId, extraction.userId));
  if (!connection) throw new BusinessRuleError("Connect Google Calendar first", "CALENDAR_NOT_CONNECTED");
  if (connection.status !== "active") throw new BusinessRuleError("Google no longer lets Atlas add events. Connect Google Calendar again.", "CALENDAR_ACCESS_REVOKED");

  const approved = events.filter((e) => e.status === "approved");
  if (approved.length === 0) throw new BusinessRuleError("Tick the events to add first", "NOTHING_APPROVED");
  if (approved.length > MAX_GOOGLE_EVENTS) {
    throw new BusinessRuleError(`Up to ${MAX_GOOGLE_EVENTS} events can go to Google Calendar at once. Untick some, or download the calendar file.`, "TOO_MANY_EVENTS");
  }
  const wanted = planEvents(extraction, approved, documentName).map((p) => toGoogleEvent(p, extraction.timeZone));

  // One send at a time per reading: a second press while one runs is refused, not doubled.
  const now = new Date();
  const [claimed] = await db
    .update(dateExtractions)
    .set({ googleSyncStartedAt: now })
    .where(
      and(
        eq(dateExtractions.id, extraction.id),
        or(isNull(dateExtractions.googleSyncStartedAt), lt(dateExtractions.googleSyncStartedAt, new Date(now.getTime() - SEND_LEASE_MS))),
      ),
    )
    .returning({ id: dateExtractions.id });
  if (!claimed) throw new BusinessRuleError("These events are being sent to Google Calendar already", "CALENDAR_SEND_RUNNING");

  const { google, secrets } = calendar;
  try {
    const refresh = secrets.open(connection.refreshToken, REFRESH_TOKEN_CONTEXT);
    if (!refresh) throw new GoogleAccessRevoked("Token cannot be opened");
    const token = await google.accessToken(refresh);

    // The calendar made last time, if it's still there in this account; else a new one.
    let calendarId =
      extraction.googleCalendarId && extraction.googleCalendarAccount === connection.googleEmail && (await google.calendarExists(token, extraction.googleCalendarId))
        ? extraction.googleCalendarId
        : null;
    if (!calendarId) {
      const name = documentName.replace(/\.[^.]+$/, "") || documentName;
      calendarId = await google.createCalendar(
        token,
        `${name} (Atlas)`.slice(0, 250),
        `Dates Atlas read from "${documentName}". Atlas changes only this calendar.`,
        extraction.timeZone,
      );
      // Kept at once, so a send that fails halfway reuses this calendar next time.
      await db
        .update(dateExtractions)
        .set({ googleCalendarId: calendarId, googleCalendarAccount: connection.googleEmail })
        .where(eq(dateExtractions.id, extraction.id));
    }

    const keep = new Set(wanted.map((e) => e.id));
    const stale = (await google.eventIds(token, calendarId)).filter((id) => isAtlasEvent(id) && !keep.has(id));
    await inParallel(wanted, (event) => google.putEvent(token, calendarId, event));
    await inParallel(stale, (id) => google.deleteEvent(token, calendarId, id));

    await db.update(dateExtractions).set({ googleSyncedAt: new Date(), googleSyncStartedAt: null }).where(eq(dateExtractions.id, extraction.id));
    return { calendarId, sent: wanted.length, removed: stale.length };
  } catch (err) {
    await db.update(dateExtractions).set({ googleSyncStartedAt: null }).where(eq(dateExtractions.id, extraction.id));
    if (err instanceof GoogleAccessRevoked) {
      await db.update(calendarConnections).set({ status: "needs_reconnect" }).where(eq(calendarConnections.userId, extraction.userId));
      throw new BusinessRuleError("Google no longer lets Atlas add events. Connect Google Calendar again.", "CALENDAR_ACCESS_REVOKED");
    }
    throw calendarProblem(err);
  }
}
