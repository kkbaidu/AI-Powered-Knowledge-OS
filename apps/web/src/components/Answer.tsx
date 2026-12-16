"use client";

import { useState, type ReactNode } from "react";
import { answerPieces } from "@/lib/answerText";
import { hasUnsupportedDraft, markedRuns, searchedLabel, type Grounding } from "@/lib/grounding";
import { AlertIcon, CheckIcon } from "./Icons";

// An answer with its citations as buttons. Text is rendered by React, which escapes it,
// so an answer quoting a hostile document cannot inject HTML. Sentences its sources don't
// back are underlined (ADR-041).
export function Answer({
  text,
  isSource,
  onCite,
  selected,
  grounding,
}: {
  text: string;
  isSource: (n: number) => boolean;
  onCite: (n: number) => void;
  selected?: number | null;
  grounding?: Grounding | null;
}) {
  const render = (part: string, key: string) =>
    answerPieces(part, isSource).map((piece, i) => {
      if (piece.type === "code") return <pre key={`${key}-${i}`}>{piece.text}</pre>;
      if (piece.type === "text") return <span key={`${key}-${i}`}>{piece.text}</span>;
      return piece.numbers.map((n) => (
        <button
          key={`${key}-${i}-${n}`}
          type="button"
          className={n === selected ? "cite selected" : "cite"}
          aria-label={`Show source ${n}`}
          onClick={() => onCite(n)}
        >
          {n}
        </button>
      ));
    });
  return (
    <div className="answer">
      {markedRuns(text, grounding).map((run, r) =>
        run.unsupported ? (
          <span key={r} className="unsupported" title="Not in the sources it cites">
            {render(run.text, String(r))}
            <span className="sr-only"> (not in the sources it cites)</span>
          </span>
        ) : (
          render(run.text, String(r))
        ),
      )}
    </div>
  );
}

// The line under an answer: how it held up against its sources, and where it looked.
export function GroundingNote({ grounding }: { grounding: Grounding }) {
  const where = (
    <span title={grounding.searched.map((w) => w.name).join(", ")}>Searched {searchedLabel(grounding.searched)}</span>
  );
  if (grounding.verdict === "unchecked") {
    return (
      <span className="status">
        <AlertIcon />
        <span>Couldn&apos;t check this answer against its sources · {where}</span>
      </span>
    );
  }
  return (
    <span className="status">
      {grounding.verdict === "grounded" && <CheckIcon />}
      <span>
        {grounding.verdict === "grounded" ? "Every sentence is in its sources" : "Underlined sentences aren't in their sources"} ·{" "}
        {where}
      </span>
    </span>
  );
}

// In place of an answer nothing backs: say so, and where it looked. What the AI wrote
// anyway stays one click away, labelled, rather than presented as an answer.
export function NotFound({ grounding, draft }: { grounding: Grounding; draft?: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="not-found">
      <p className="not-found-title">Not found in your documents</p>
      <p className="not-found-where">
        Searched <span title={grounding.searched.map((w) => w.name).join(", ")}>{searchedLabel(grounding.searched)}</span>. Try
        other words, or add the document that has the answer.
      </p>
      {draft && hasUnsupportedDraft(grounding) && (
        <>
          <button type="button" className="text-link quiet" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? "Hide what the AI wrote" : "Show what the AI wrote anyway"}
          </button>
          {open && <div className="not-found-draft">{draft}</div>}
        </>
      )}
    </div>
  );
}
