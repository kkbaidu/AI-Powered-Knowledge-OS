// Turns an answer into pieces the page can render safely: plain text, code blocks and
// citation markers. React escapes text, so nothing in an answer can become HTML. This is
// why there is no Markdown library: the model's output, which may quote a hostile
// document, never reaches innerHTML.
export type Piece = { type: "text"; text: string } | { type: "code"; text: string } | { type: "cite"; numbers: number[] };

const FENCE = /```[^\n]*\n?([\s\S]*?)(?:```|$)/g; // an unclosed fence (still streaming) runs to the end
const CITATION = /\[(\d{1,3}(?:\s*,\s*\d{1,3})*)\]/g; // [1], [1][2] and [1, 4], as the API reads them

export function answerPieces(answer: string, isSource: (n: number) => boolean): Piece[] {
  const pieces: Piece[] = [];
  let last = 0;
  for (const fence of answer.matchAll(FENCE)) {
    pieces.push(...withCitations(answer.slice(last, fence.index), isSource));
    pieces.push({ type: "code", text: fence[1]!.replace(/\n$/, "") });
    last = fence.index + fence[0].length;
  }
  pieces.push(...withCitations(answer.slice(last), isSource));
  return pieces.filter((p) => p.type !== "text" || p.text.length > 0);
}

function withCitations(text: string, isSource: (n: number) => boolean): Piece[] {
  const pieces: Piece[] = [];
  let last = 0;
  for (const match of text.matchAll(CITATION)) {
    const numbers = match[1]!.split(",").map(Number).filter(isSource);
    if (numbers.length === 0) continue; // "[7]" with no source 7 stays as written
    pieces.push({ type: "text", text: text.slice(last, match.index) }, { type: "cite", numbers });
    last = match.index + match[0].length;
  }
  pieces.push({ type: "text", text: text.slice(last) });
  return pieces;
}

// The source numbers an answer actually cites, in order, each once. Used while streaming,
// when the search has sent every passage it found but the answer may cite only a few.
export function citedNumbers(answer: string, isSource: (n: number) => boolean): number[] {
  const seen = new Set<number>();
  for (const piece of answerPieces(answer, isSource)) if (piece.type === "cite") piece.numbers.forEach((n) => seen.add(n));
  return [...seen].sort((a, b) => a - b);
}
