import { sql } from "drizzle-orm";
import { boolean, check, date, index, integer, pgEnum, pgTable, smallint, text, time, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { documentChunks, documents } from "./documents.js";
import { timestamps, users } from "./identity.js";

// Dates read from a document, for one person's calendar (ADR-057).
// queued: waiting for the worker. reading: the worker has it. ready: events to review. failed: see failure_reason.
export const dateExtractionStatus = pgEnum("date_extraction_status", ["queued", "reading", "ready", "failed"]);
export const dateExtractionFailure = pgEnum("date_extraction_failure", [
  "too_long", // more text than one reading takes; split the document
  "processing_error", // kept failing for another reason
]);
export const eventConfidence = pgEnum("event_confidence", ["high", "medium", "low"]);
// proposed: waiting for the person. approved: goes into their calendar. dismissed: left out.
export const proposedEventStatus = pgEnum("proposed_event_status", ["proposed", "approved", "dismissed"]);

/* ───────────── date_extractions ───────────── */
// One per person per document: their reading of its dates. Private to them, like a
// conversation, because what goes into a calendar is theirs. Deleting the document or the
// person deletes it.
export const dateExtractions = pgTable(
  "date_extractions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    status: dateExtractionStatus("status").notNull().default("queued"),
    failureReason: dateExtractionFailure("failure_reason"),
    // The person's IANA time zone, e.g. "Africa/Accra": a timetable's 9:00 is 9:00 where they are.
    timeZone: text("time_zone").notNull(),
    // When the term or schedule runs, if the document says (the person can set or correct it).
    // A weekly event with only a weekday ("Monday 9:00") starts on the first such day from
    // term_start and repeats until term_end.
    termStart: date("term_start"),
    termEnd: date("term_end"),
    attempts: integer("attempts").notNull().default(0),
    // Set while the worker reads it, and when a failed try waits to be tried again.
    startedAt: timestamp("started_at", { withTimezone: true }),
    // Events the model gave whose quote wasn't in the passage it named: left out, counted.
    dropped: integer("dropped").notNull().default(0),
    model: text("model"),
    // The Google calendar Atlas made for these events (ADR-058), in which Google account. A
    // calendar of its own per document: hidden, shared or deleted in Google as one.
    googleCalendarId: text("google_calendar_id"),
    googleCalendarAccount: text("google_calendar_account"),
    googleSyncedAt: timestamp("google_synced_at", { withTimezone: true }),
    // Set while events are sent to Google, so two presses don't send them twice at once.
    googleSyncStartedAt: timestamp("google_sync_started_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    unique("date_extractions_document_user_uq").on(t.documentId, t.userId),
    index("date_extractions_user_idx").on(t.userId),
    index("date_extractions_due_idx").on(t.startedAt).where(sql`${t.status} in ('queued', 'reading')`),
    check("date_extractions_failure_only_failed", sql`(${t.status} = 'failed') = (${t.failureReason} is not null)`),
  ],
);

/* ───────────── proposed_events ───────────── */
// One event the document's text supports, with the exact words it came from.
export const proposedEvents = pgTable(
  "proposed_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    extractionId: uuid("extraction_id")
      .notNull()
      .references(() => dateExtractions.id, { onDelete: "cascade" }),
    position: integer("position").notNull(), // the document's order
    title: text("title").notNull(),
    // A dated event has `date`. A timetable row may give only a weekday (1 Monday … 7 Sunday):
    // it then repeats weekly through the term.
    date: date("date"),
    weekday: smallint("weekday"),
    repeatsWeekly: boolean("repeats_weekly").notNull().default(false),
    endDate: date("end_date"), // a span of whole days, such as an exam week
    startTime: time("start_time"), // none: an all-day event
    endTime: time("end_time"),
    location: text("location"),
    // Where it came from. The chunk can be replaced when the document is processed again; the quote stays.
    chunkId: uuid("chunk_id").references(() => documentChunks.id, { onDelete: "set null" }),
    quote: text("quote").notNull(),
    confidence: eventConfidence("confidence").notNull(),
    status: proposedEventStatus("status").notNull().default("proposed"),
    ...timestamps,
  },
  (t) => [
    index("proposed_events_extraction_idx").on(t.extractionId, t.position),
    check("proposed_events_has_a_day", sql`${t.date} is not null or ${t.weekday} is not null`),
    check("proposed_events_weekday_range", sql`${t.weekday} is null or ${t.weekday} between 1 and 7`),
    check("proposed_events_weekday_repeats", sql`${t.weekday} is null or ${t.repeatsWeekly}`),
    check("proposed_events_end_after_start", sql`${t.endTime} is null or (${t.startTime} is not null and ${t.endTime} > ${t.startTime})`),
    check("proposed_events_end_date_after", sql`${t.endDate} is null or (${t.date} is not null and ${t.endDate} >= ${t.date})`),
  ],
);

// active: Atlas may add events. needs_reconnect: Google stopped accepting the token (revoked,
// expired, password changed), so nothing is sent until the person connects again.
export const calendarConnectionStatus = pgEnum("calendar_connection_status", ["active", "needs_reconnect"]);

/* ───────────── calendar_connections ───────────── */
// A person's Google Calendar (ADR-058): one per person, theirs alone. It may only make
// calendars and manage the events in the calendars it made (calendar.app.created).
export const calendarConnections = pgTable("calendar_connections", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  googleEmail: text("google_email").notNull(),
  // Sealed with the connector key (infra/secretBox.ts); never stored or logged in clear.
  refreshToken: text("refresh_token").notNull(),
  status: calendarConnectionStatus("status").notNull().default("active"),
  ...timestamps,
});
