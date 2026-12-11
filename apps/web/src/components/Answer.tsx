"use client";

import { answerPieces } from "@/lib/answerText";

// An answer with its citations as buttons. Text is rendered by React, which escapes it,
// so an answer quoting a hostile document cannot inject HTML.
export function Answer({
  text,
  isSource,
  onCite,
  selected,
}: {
  text: string;
  isSource: (n: number) => boolean;
  onCite: (n: number) => void;
  selected?: number | null;
}) {
  return (
    <div className="answer">
      {answerPieces(text, isSource).map((piece, i) => {
        if (piece.type === "code") return <pre key={i}>{piece.text}</pre>;
        if (piece.type === "text") return <span key={i}>{piece.text}</span>;
        return piece.numbers.map((n) => (
          <button
            key={`${i}-${n}`}
            type="button"
            className={n === selected ? "cite selected" : "cite"}
            aria-label={`Show source ${n}`}
            onClick={() => onCite(n)}
          >
            {n}
          </button>
        ));
      })}
    </div>
  );
}
