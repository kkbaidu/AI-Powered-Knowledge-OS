import type { DateExtraction, ProposedEvent } from "./dates.repository.js";

// Approved events as an iCalendar file (RFC 5545), which Google Calendar, Apple Calendar and
// Outlook all import (ADR-057). Times are local to the person's time zone, named by its IANA
// id; a weekly class repeats until the term ends.

type Event = Pick<
  ProposedEvent,
  "id" | "title" | "date" | "weekday" | "repeatsWeekly" | "endDate" | "startTime" | "endTime" | "location" | "quote"
>;

export class TermNeededError extends Error {
  constructor(readonly missing: "start" | "end") {
    super(`Weekly events need the term's ${missing}`);
    this.name = "TermNeededError";
  }
}

const compactDate = (iso: string) => iso.replaceAll("-", "");
const compactTime = (time: string) => `${time.slice(0, 2)}${time.slice(3, 5)}00`;

export function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// The first day on or after `from` that is the weekday (1 Monday … 7 Sunday).
export function firstWeekday(from: string, weekday: number): string {
  const day = new Date(`${from}T00:00:00Z`).getUTCDay() || 7;
  return addDays(from, (weekday - day + 7) % 7);
}

// A wall-clock time in a time zone, as a UTC instant. The offset is read from Intl, then
// checked once more at the result, which settles days when clocks change.
export function zonedToUtc(date: string, time: string, timeZone: string): Date {
  const wall = Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), +time.slice(0, 2), +time.slice(3, 5), +(time.slice(6, 8) || 0));
  const offsetAt = (instant: number) => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
        .formatToParts(new Date(instant))
        .map((p) => [p.type, p.value]),
    );
    return Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!, +parts.second!) - instant;
  };
  let utc = wall - offsetAt(wall);
  utc = wall - offsetAt(utc);
  return new Date(utc);
}

const utcStamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

// Text values escape \ ; , and line breaks (RFC 5545 3.3.11).
const text = (value: string) => value.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

// Lines longer than 75 octets continue on the next line after a space (RFC 5545 3.1),
// without splitting a character.
export function fold(line: string): string {
  const out: string[] = [];
  let current = "";
  let bytes = 0;
  for (const ch of line) {
    const size = Buffer.byteLength(ch);
    if (bytes + size > (out.length === 0 ? 75 : 74)) {
      out.push(current);
      current = "";
      bytes = 0;
    }
    current += ch;
    bytes += size;
  }
  out.push(current);
  return out.join("\r\n ");
}

// When each approved event happens, worked out once for both the calendar file and Google
// Calendar (ADR-058), so the two can never disagree.
export interface PlannedEvent {
  event: Event;
  start: string; // the first (or only) day
  // A timed event's end, or an all-day event's last day. A timed event with no end lasts an hour.
  end: { date: string; time: string | null };
  endGiven: boolean; // false: the hour is Atlas's guess
  // A weekly event's RRULE, with UNTIL as the standard wants it: UTC when the start has a
  // time zone, a date when the event is all-day.
  rrule: string | null;
  description: string;
}

// A wall-clock time plus minutes, rolling over midnight.
export function addMinutes(date: string, time: string, minutes: number): { date: string; time: string } {
  const total = +time.slice(0, 2) * 60 + +time.slice(3, 5) + minutes;
  const days = Math.floor(total / 1440);
  const rest = total - days * 1440;
  return { date: addDays(date, days), time: `${String(Math.floor(rest / 60)).padStart(2, "0")}:${String(rest % 60).padStart(2, "0")}` };
}

export function planEvents(extraction: Pick<DateExtraction, "timeZone" | "termStart" | "termEnd">, events: Event[], documentName: string): PlannedEvent[] {
  const { timeZone, termStart, termEnd } = extraction;
  return events.map((event) => {
    if (event.repeatsWeekly && !termEnd) throw new TermNeededError("end");
    const start = event.date ?? (termStart ? firstWeekday(termStart, event.weekday!) : null);
    if (!start) throw new TermNeededError("start");
    const end = event.startTime
      ? event.endTime
        ? { date: start, time: event.endTime }
        : addMinutes(start, event.startTime, 60)
      : { date: event.endDate ?? start, time: null };
    const until = event.repeatsWeekly ? (event.startTime ? utcStamp(zonedToUtc(termEnd!, "23:59:59", timeZone)) : compactDate(termEnd!)) : null;
    return {
      event,
      start,
      end,
      endGiven: !event.startTime || event.endTime !== null,
      rrule: until ? `RRULE:FREQ=WEEKLY;UNTIL=${until}` : null,
      description: `From "${documentName}": "${event.quote}"`,
    };
  });
}

export function toIcs(
  extraction: Pick<DateExtraction, "timeZone" | "termStart" | "termEnd">,
  events: Event[],
  documentName: string,
  now = new Date(),
): string {
  const { timeZone } = extraction;
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Atlas//Dates from documents//EN", "CALSCALE:GREGORIAN", `X-WR-TIMEZONE:${timeZone}`];

  for (const { event, start, end, endGiven, rrule, description } of planEvents(extraction, events, documentName)) {
    lines.push("BEGIN:VEVENT", `UID:${event.id}@atlas`, `DTSTAMP:${utcStamp(now)}`, `SUMMARY:${text(event.title)}`);
    if (event.startTime) {
      lines.push(`DTSTART;TZID=${timeZone}:${compactDate(start)}T${compactTime(event.startTime)}`);
      lines.push(endGiven ? `DTEND;TZID=${timeZone}:${compactDate(end.date)}T${compactTime(end.time!)}` : "DURATION:PT1H");
    } else {
      lines.push(`DTSTART;VALUE=DATE:${compactDate(start)}`, `DTEND;VALUE=DATE:${compactDate(addDays(end.date, 1))}`);
    }
    if (rrule) lines.push(rrule);
    if (event.location) lines.push(`LOCATION:${text(event.location)}`);
    lines.push(`DESCRIPTION:${text(description)}`, "END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return `${lines.map(fold).join("\r\n")}\r\n`;
}
