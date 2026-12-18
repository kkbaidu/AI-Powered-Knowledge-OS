import type { DateExtraction, ProposedEvent } from "./types";

// Dates read from a document (ADR-057): how an event reads, and how the list is ordered.

const WEEKDAYS = ["", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const weekdayOf = (iso: string) => new Date(`${iso}T00:00:00Z`).getUTCDay() || 7;

// "Fri 26 Feb 2027": the event's own date, shown in the UTC calendar so no time zone moves it a day.
export function formatDate(iso: string, withYear = true): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
      .formatToParts(new Date(`${iso}T00:00:00Z`))
      .map((p) => [p.type, p.value]),
  );
  return [parts.weekday, parts.day, parts.month, withYear ? parts.year : null].filter(Boolean).join(" ");
}

export function formatTimes(event: Pick<ProposedEvent, "startTime" | "endTime">): string {
  if (!event.startTime) return "All day";
  return event.endTime ? `${event.startTime}–${event.endTime}` : event.startTime;
}

// When an event happens, in words: "Every Monday · 09:00–11:00", "Fri 26 Feb 2027 · 17:00",
// "Mon 3 May – Fri 14 May 2027".
export function when(event: ProposedEvent): string {
  if (event.date && event.endDate) return `${formatDate(event.date, false)} – ${formatDate(event.endDate)}`;
  const day = event.repeatsWeekly
    ? `Every ${WEEKDAYS[event.weekday ?? (event.date ? weekdayOf(event.date) : 0)]}${event.date ? ` from ${formatDate(event.date, false)}` : ""}`
    : formatDate(event.date!);
  return `${day} · ${formatTimes(event)}`;
}

// Weekly events first, Monday to Sunday by time; then dated ones, soonest first.
export function groupEvents(events: ProposedEvent[]): { weekly: ProposedEvent[]; dated: ProposedEvent[] } {
  const weekly = events
    .filter((e) => e.repeatsWeekly)
    .sort((a, b) => (a.weekday ?? weekdayOf(a.date!)) - (b.weekday ?? weekdayOf(b.date!)) || (a.startTime ?? "").localeCompare(b.startTime ?? ""));
  const dated = events
    .filter((e) => !e.repeatsWeekly)
    .sort((a, b) => a.date!.localeCompare(b.date!) || (a.startTime ?? "").localeCompare(b.startTime ?? ""));
  return { weekly, dated };
}

// What still stops the approved events from being exported, in words; null when nothing does.
export function exportProblem(extraction: Pick<DateExtraction, "termStart" | "termEnd">, events: ProposedEvent[]): string | null {
  const approved = events.filter((e) => e.status === "approved");
  if (approved.length === 0) return "Tick the events to add to your calendar.";
  if (approved.some((e) => e.repeatsWeekly && !e.date) && !extraction.termStart) return "Set when the term starts: weekly classes begin then.";
  if (approved.some((e) => e.repeatsWeekly) && !extraction.termEnd) return "Set when the term ends: weekly classes repeat until then.";
  return null;
}

export const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
