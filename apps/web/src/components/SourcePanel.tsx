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
  // Escape closes the sheet, as it would any side panel.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <aside className="sheet" aria-label={`Source ${source.number}`}>
      <div className="sheet-bar">
        <span className="label">
          <span className="cite" aria-hidden="true">
            {source.number}
          </span>
          Source
        </span>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close source">
          <CloseIcon />
        </button>
      </div>
      <div className="sheet-body">
        {source.document ? (
          <>
            <div className="sheet-doc">
              <span className="doc-icon">
                <DocumentIcon size={16} />
              </span>
              <div>
                <h2>{source.document.name}</h2>
                {source.section && <p>{source.section}</p>}
              </div>
            </div>
            {source.page && (
              <dl className="meta">
                <dt>Page</dt>
                <dd>{source.page}</dd>
              </dl>
            )}
            {source.text ? (
              <>
                <p className="passage-label">Passage used in the answer</p>
                <blockquote className="passage">{source.text}</blockquote>
              </>
            ) : (
              <p className="pending thinking">The passage appears here when the answer is finished.</p>
            )}
          </>
        ) : (
          <p className="gone">This source was deleted, or you no longer have access to it.</p>
        )}
      </div>
    </aside>
  );
}
