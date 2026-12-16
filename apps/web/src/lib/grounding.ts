// How an answer held up against its sources (apps/api/src/chat/grounding.ts, ADR-041).
export type SentenceVerdict = "supported" | "unsupported" | "no_claim";

export interface Grounding {
  verdict: "grounded" | "partial" | "not_found" | "unchecked";
  sentences: { start: number; end: number; verdict: SentenceVerdict | null }[];
  searched: { id: string; name: string }[];
}

// The answer cut into runs of text, each either backed by its sources or not, so the page
// can underline what isn't. A code block is never cut: its sentences can't be marked, so
// such an answer is shown as written (the note under it still gives the verdict).
export function markedRuns(text: string, grounding: Grounding | null | undefined): { text: string; unsupported: boolean }[] {
  const unsupported = (grounding?.sentences ?? []).filter((s) => s.verdict === "unsupported").sort((a, b) => a.start - b.start);
  if (unsupported.length === 0 || text.includes("```")) return [{ text, unsupported: false }];
  const runs: { text: string; unsupported: boolean }[] = [];
  let at = 0;
  for (const { start, end } of unsupported) {
    if (start < at || end > text.length) continue; // offsets that don't fit this text
    if (start > at) runs.push({ text: text.slice(at, start), unsupported: false });
    runs.push({ text: text.slice(start, end), unsupported: true });
    at = end;
  }
  if (at < text.length) runs.push({ text: text.slice(at), unsupported: false });
  return runs;
}

// "Operations", "Operations and Finance", "Finance, HR and Operations", then "4 workspaces".
export function searchedLabel(searched: Grounding["searched"]): string {
  const names = searched.map((w) => w.name);
  if (names.length === 0) return "no workspaces";
  if (names.length > 3) return `${names.length} workspaces`;
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

// The model wrote an answer that nothing supported, as opposed to saying it found nothing:
// worth offering to show, clearly labelled, since it's what the AI actually said.
export const hasUnsupportedDraft = (g: Grounding) => g.verdict === "not_found" && g.sentences.some((s) => s.verdict === "unsupported");
