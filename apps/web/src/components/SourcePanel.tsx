"use client";

import { useEffect } from "react";
import { CloseIcon, DocumentIcon } from "./Icons";

export interface ShownSource {
  number: number;
  // null: the document was deleted, or the person can no longer see it (ADR-014)
  document: { name: string } | null;
  section: string | null;
  page: number | null;
  text: string | null; // only once the answer is saved; the stream sends where, not what
}

export function SourcePanel({ source, onClose }: { source: ShownSource; onClose: () => void }) {
  const where = [source.section, source.page ? `page ${source.page}` : null].filter(Boolean).join(" · ");

  // Escape closes the panel, as it would any side sheet.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <aside className="sources" aria-label={`Source ${source.number}`}>
      <header>
        <span className="badge">
          <span className="cite" aria-hidden="true">{source.number}</span>
          Source
        </span>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close source">
          <CloseIcon />
        </button>
      </header>
      <div className="body">
        {source.document ? (
          <>
            <p className="document">
              <DocumentIcon />
              {source.document.name}
            </p>
            {where && <p className="where muted">{where}</p>}
            {source.text ? (
              <blockquote>{source.text}</blockquote>
            ) : (
              <p className="pending thinking">The passage appears here when the answer is finished.</p>
            )}
          </>
        ) : (
          <p className="muted">This source was deleted, or you no longer have access to it.</p>
        )}
      </div>
    </aside>
  );
}
