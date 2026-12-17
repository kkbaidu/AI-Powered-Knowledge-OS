import { z } from "zod";
import type { DateContext, DateReader } from "../ai/geminiDates.js";
import { GeminiReadError } from "../ai/geminiRead.js";

// Turns a document's passages into events a person can review (ADR-057). The model proposes;
// this checks. Every event must quote the passage it names, word for word: one that doesn't
// is left out, because an event Atlas can't point to is one it can't stand behind.

export interface Passage {
  chunkId: string;
  text: string;
}

export interface ReadEvent {
  title: string;
  date: string | null; // YYYY-MM-DD
  weekday: number | null; // 1 Monday … 7 Sunday, when the document gives no date
  repeatsWeekly: boolean;
  endDate: string | null;
  startTime: string | null; // HH:MM
  endTime: string | null;
  location: string | null;
  chunkId: string;
  quote: string;
  confidence: "high" | "medium" | "low";
}

export interface DateReading {
  events: ReadEvent[];
  dropped: number;
  term: { start: string | null; end: string | null };
}

// About 10,000 tokens of text a request: a long syllabus or contract fits in one, and each
// answer stays far from the output limit.
export const BATCH_CHARS = 40_000;
export const MAX_BATCHES = 10;
export const MAX_EVENTS = 500;
const MAX_TEXT = 200;

export class TooLongError extends Error {
  constructor() {
    super("The document has more text than one date reading takes");
    this.name = "TooLongError";
  }
}

const answer = z.object({
  term: z.object({ start: z.string(), end: z.string() }),
  events: z.array(
    z.object({
      title: z.string(),
      date: z.string(),
      weekday: z.string(),
      repeatsWeekly: z.boolean(),
      endDate: z.string(),
      startTime: z.string(),
      endTime: z.string(),
      location: z.string(),
      passage: z.number().int(),
      quote: z.string(),
      confidence: z.enum(["high", "medium", "low"]),
    }),
  ),
});

const WEEKDAYS: Record<string, number> = { MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6, SUN: 7 };

export function isoDate(value: string): string | null {
  const s = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s) ? s : null;
}

export function clockTime(value: string): string | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const [h, min] = [Number(m[1]), Number(m[2])];
  return h < 24 && min < 60 ? `${String(h).padStart(2, "0")}:${m[2]}` : null;
}

// For comparing a quote with its passage: the model may straighten quotes, change a dash, or
// join lines; none of that changes what the words say.
export function comparable(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[‘’`´]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‐‑‒–—−]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

const short = (text: string) => {
  const t = text.trim().replace(/\s+/g, " ");
  return t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT - 1)}…` : t;
};

// Passages in order, numbered from 1 across the whole document, in batches of at most BATCH_CHARS.
export function batchPassages(passages: Passage[]): { number: number; passage: Passage }[][] {
  const batches: { number: number; passage: Passage }[][] = [];
  let current: { number: number; passage: Passage }[] = [];
  let size = 0;
  passages.forEach((passage, i) => {
    if (current.length > 0 && size + passage.text.length > BATCH_CHARS) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push({ number: i + 1, passage });
    size += passage.text.length;
  });
  if (current.length > 0) batches.push(current);
  if (batches.length > MAX_BATCHES) throw new TooLongError();
  return batches;
}

// One raw event, checked against the passages it may cite. null: left out.
export function checkEvent(
  raw: z.infer<typeof answer>["events"][number],
  passages: Map<number, Passage>,
): ReadEvent | null {
  const passage = passages.get(raw.passage);
  const quote = raw.quote.trim();
  if (!passage || !quote || !comparable(passage.text).includes(comparable(quote))) return null;

  const title = short(raw.title);
  const date = isoDate(raw.date);
  const weekday = date ? null : (WEEKDAYS[raw.weekday] ?? null);
  if (!title || (!date && !weekday)) return null;

  const startTime = clockTime(raw.startTime);
  const end = clockTime(raw.endTime);
  const endDate = isoDate(raw.endDate);
  return {
    title,
    date,
    weekday,
    repeatsWeekly: weekday !== null || raw.repeatsWeekly,
    endDate: date && endDate && endDate > date ? endDate : null,
    startTime,
    endTime: startTime && end && end > startTime ? end : null,
    location: short(raw.location) || null,
    chunkId: passage.chunkId,
    quote: quote.length > 500 ? quote.slice(0, 500) : quote,
    confidence: raw.confidence,
  };
}

export async function readDates(reader: DateReader, passages: Passage[], context: DateContext): Promise<DateReading> {
  const events: ReadEvent[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  const term: DateReading["term"] = { start: null, end: null };

  for (const batch of batchPassages(passages)) {
    const parsed = answer.safeParse(await reader.read(batch.map((b) => ({ number: b.number, text: b.passage.text })), context));
    if (!parsed.success) throw new GeminiReadError("bad_response", parsed.error.message);
    const byNumber = new Map(batch.map((b) => [b.number, b.passage]));

    term.start ??= isoDate(parsed.data.term.start);
    term.end ??= isoDate(parsed.data.term.end);
    for (const raw of parsed.data.events) {
      const event = checkEvent(raw, byNumber);
      if (!event) {
        dropped++;
        continue;
      }
      // The same class can be named in a grid and again in a list: once is enough.
      const key = [event.title.toLowerCase(), event.date, event.weekday, event.startTime].join("|");
      if (seen.has(key) || events.length >= MAX_EVENTS) continue;
      seen.add(key);
      events.push(event);
    }
  }
  if (term.start && term.end && term.end < term.start) term.end = null;
  return { events, dropped, term };
}
