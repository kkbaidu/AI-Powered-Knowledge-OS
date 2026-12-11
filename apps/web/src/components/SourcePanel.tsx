"use client";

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
  return (
    <aside className="sources" aria-label={`Source ${source.number}`}>
      <header>
        <strong>Source {source.number}</strong>
        <button type="button" className="link" onClick={onClose} aria-label="Close source">
          ✕
        </button>
      </header>
      {source.document ? (
        <>
          <p className="document">{source.document.name}</p>
          {where && <p className="muted">{where}</p>}
          {source.text ? (
            <blockquote>{source.text}</blockquote>
          ) : (
            <p className="muted">The passage appears here when the answer is finished.</p>
          )}
        </>
      ) : (
        <p className="muted">This source was deleted, or you no longer have access to it.</p>
      )}
    </aside>
  );
}
