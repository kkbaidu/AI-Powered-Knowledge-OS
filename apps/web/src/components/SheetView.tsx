"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { columnStyles, parseSheetPassage, sheetBlocks, type SheetRow } from "@/lib/sheetView";
import type { OpenedSource } from "@/lib/sourceView";

// A sheet can have tens of thousands of rows, far more than a page should hold: it opens
// with the passages around the cited one, and shows more when asked.
const AROUND = 10;
const MORE = 30;

// The rows Atlas read, as a table again, with the cited ones marked (ADR-061).
export function SheetView({ source }: { source: OpenedSource }) {
  const { passages, chunkId } = source;
  const cited = Math.max(0, passages.findIndex((p) => p.id === chunkId));
  const [from, setFrom] = useState(Math.max(0, cited - AROUND));
  const [to, setTo] = useState(Math.min(passages.length, cited + AROUND + 1));
  const blocks = useMemo(() => sheetBlocks(passages.slice(from, to), chunkId), [passages, from, to, chunkId]);
  const citedRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    citedRef.current?.scrollIntoView({ block: "center", inline: "nearest" });
  }, [chunkId]);

  // Rows added above would push the ones being read out of sight: keep the same distance
  // to the end, so they stay where they are.
  const viewRef = useRef<HTMLElement | null>(null);
  const toEnd = useRef<number | null>(null);
  const showEarlier = () => {
    const scroller = viewRef.current?.parentElement;
    if (scroller) toEnd.current = scroller.scrollHeight - scroller.scrollTop;
    setFrom(Math.max(0, from - MORE));
  };
  useLayoutEffect(() => {
    const scroller = viewRef.current?.parentElement;
    if (scroller && toEnd.current !== null) scroller.scrollTop = scroller.scrollHeight - toEnd.current;
    toEnd.current = null;
  }, [from]);

  return (
    <article className="sheet-view" ref={viewRef}>
      {from > 0 && (
        <button type="button" className="text-link quiet sheet-more" onClick={showEarlier}>
          Show earlier rows
        </button>
      )}
      {blocks.map((block) => (
        <section key={block.id}>
          {block.sheet && <h3>{block.sheet}</h3>}
          {block.intro && <p className="sheet-intro">{block.intro}</p>}
          {block.text !== null ? (
            <p className={block.cited ? "sheet-text cited" : "sheet-text"} ref={block.cited ? (citedRef as Ref<HTMLParagraphElement>) : undefined}>
              {block.text}
            </p>
          ) : (
            <SheetTable columns={block.columns} rows={block.rows} citedRef={citedRef as Ref<HTMLTableRowElement>} />
          )}
        </section>
      ))}
      {to < passages.length && (
        <button type="button" className="text-link quiet sheet-more" onClick={() => setTo(Math.min(passages.length, to + MORE))}>
          Show later rows
        </button>
      )}
    </article>
  );
}

// The same rows in the narrow source panel, where a wide table scrolls sideways.
export function SheetPassage({ text }: { text: string }) {
  const part = useMemo(() => parseSheetPassage(text), [text]);
  if (!part) return <blockquote className="passage">{text}</blockquote>;
  return (
    <div className="sheet-passage" role="region" aria-label="Rows used in the answer" tabIndex={0}>
      {part.intro && <p className="sheet-intro">{part.intro}</p>}
      <SheetTable columns={part.columns} rows={part.rows} />
    </div>
  );
}

export function SheetTable({ columns, rows, citedRef }: { columns: string[]; rows: (SheetRow & { cited?: boolean })[]; citedRef?: Ref<HTMLTableRowElement> }) {
  const styles = useMemo(() => columnStyles({ columns, rows }), [columns, rows]);
  const firstCited = rows.find((r) => r.cited);
  return (
    <table className="sheet-rows">
      <thead>
        <tr>
          <th scope="col" className="row-number">
            Row
          </th>
          {columns.map((c, i) => (
            <th key={i} scope="col" className={styles[i]}>
              {c}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.number} className={row.cited ? "cited" : undefined} ref={row === firstCited ? citedRef : undefined}>
            <th scope="row" className="row-number">
              {row.number}
            </th>
            {columns.map((_, i) => (
              <td key={i} className={styles[i]}>
                {row.cells[i]}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
