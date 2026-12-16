// Feedback on answers and the admin quality report (apps/api/src/feedback, ADR-042).
import type { Grounding } from "./grounding";

export type Rating = "up" | "down";
export type Reason = "wrong" | "unsupported" | "incomplete" | "outdated" | "missed" | "other";
export interface Feedback {
  rating: Rating;
  reason: Reason | null;
  comment: string | null;
}

export const REASON_LABEL: Record<Reason, string> = {
  wrong: "Wrong",
  unsupported: "Not in the sources",
  incomplete: "Incomplete",
  outdated: "Out of date",
  missed: "It's in our documents",
  other: "Something else",
};

// What could be wrong depends on what the answer did: one that said "not found" can only
// have missed something.
export function reasonsFor(verdict: Grounding["verdict"] | undefined): Reason[] {
  return verdict === "not_found" ? ["missed", "other"] : ["wrong", "unsupported", "incomplete", "outdated", "other"];
}

export interface QualitySummary {
  answers: number;
  helpful: number;
  flagged: number;
  notFound: number;
}
export interface FlaggedAnswer {
  messageId: string;
  question: string | null;
  answer: string;
  verdict: Grounding["verdict"] | null;
  reason: Reason | null;
  comment: string | null;
  flaggedAt: string;
  documents: { id: string; name: string }[];
}
export interface UnansweredQuestion {
  question: string;
  count: number;
  lastAskedAt: string;
  searched: { id: string; name: string }[];
}
export interface QualityReport {
  days: 7 | 30 | 90;
  summary: QualitySummary;
  flagged: FlaggedAnswer[];
  unanswered: UnansweredQuestion[];
}

export const PERIODS = [
  { days: 7, label: "Last 7 days" },
  { days: 30, label: "Last 30 days" },
  { days: 90, label: "Last 90 days" },
] as const;

// A share of all answers, as people say it: "under 1%" rather than "0%" when there are some.
export function share(part: number, whole: number): string {
  if (whole === 0 || part === 0) return "0%";
  const pct = (part / whole) * 100;
  if (pct < 1) return "under 1%";
  return `${Math.round(pct)}%`;
}

// How the flagged answer stood against its sources: a flag on a backed answer points at
// the document, one on an unbacked answer at the AI.
export const VERDICT_LABEL: Record<Grounding["verdict"], string> = {
  grounded: "Every sentence was in its sources",
  partial: "Some sentences weren't in its sources",
  not_found: "Said it wasn't in the documents",
  unchecked: "Not checked against its sources",
};

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
export function timeAgo(iso: string, now = Date.now()): string {
  const seconds = Math.round((new Date(iso).getTime() - now) / 1000);
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [
    ["day", 86_400],
    ["hour", 3_600],
    ["minute", 60],
  ];
  for (const [unit, size] of steps) {
    if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  }
  return "just now";
}
