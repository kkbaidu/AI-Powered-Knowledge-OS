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

function addDays(iso: string, days: number): string {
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

export function toIcs(
  extraction: Pick<DateExtraction, "timeZone" | "termStart" | "termEnd">,
  events: Event[],
  documentName: string,
  now = new Date(),
): string {
  const { timeZone, termStart, termEnd } = extraction;
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Atlas//Dates from documents//EN", "CALSCALE:GREGORIAN", `X-WR-TIMEZONE:${timeZone}`];

  for (const event of events) {
    if (event.repeatsWeekly && !termEnd) throw new TermNeededError("end");
    const start = event.date ?? (termStart ? firstWeekday(termStart, event.weekday!) : null);
    if (!start) throw new TermNeededError("start");

    lines.push("BEGIN:VEVENT", `UID:${event.id}@atlas`, `DTSTAMP:${utcStamp(now)}`, `SUMMARY:${text(event.title)}`);
    if (event.startTime) {
      lines.push(`DTSTART;TZID=${timeZone}:${compactDate(start)}T${compactTime(event.startTime)}`);
      lines.push(event.endTime ? `DTEND;TZID=${timeZone}:${compactDate(start)}T${compactTime(event.endTime)}` : "DURATION:PT1H");
    } else {
      lines.push(`DTSTART;VALUE=DATE:${compactDate(start)}`, `DTEND;VALUE=DATE:${compactDate(addDays(event.endDate ?? start, 1))}`);
    }
    if (event.repeatsWeekly) {
      // UNTIL is UTC when the start has a time zone, and a date when the event is all-day.
      const until = event.startTime ? utcStamp(zonedToUtc(termEnd!, "23:59:59", timeZone)) : compactDate(termEnd!);
      lines.push(`RRULE:FREQ=WEEKLY;UNTIL=${until}`);
    }
    if (event.location) lines.push(`LOCATION:${text(event.location)}`);
    lines.push(`DESCRIPTION:${text(`From "${documentName}": "${event.quote}"`)}`, "END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return `${lines.map(fold).join("\r\n")}\r\n`;
}
