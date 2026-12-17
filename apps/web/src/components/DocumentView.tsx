"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { Api } from "@/lib/api";
import { markedItems, readingBlocks, type OpenedSource } from "@/lib/sourceView";
import { ChevronLeftIcon, ChevronRightIcon } from "./Icons";

type PdfDocument = import("pdfjs-dist").PDFDocumentProxy;

// pdf.js is large: loaded only when someone opens a PDF, and only once.
let pdfjs: Promise<typeof import("pdfjs-dist")> | null = null;
function loadPdfjs() {
  pdfjs ??= import("pdfjs-dist").then((lib) => {
    lib.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();
    return lib;
  });
  return pdfjs;
}

// A cited passage in its document (ADR-040): the PDF page itself, or the document's text.
export function DocumentView({ api, orgId, source }: { api: Api; orgId: string; source: OpenedSource }) {
  const cited = source.passages.find((p) => p.id === source.chunkId);
  if (source.document.mimeType === "application/pdf" && cited) {
    const { document: doc } = source;
    const file = `/organizations/${orgId}/workspaces/${doc.workspace.id}/documents/${doc.id}/content`;
    return <PdfView api={api} file={file} passage={cited.content} startPage={cited.page ?? 1} />;
  }
  return <ReadingView source={source} />;
}

/* ───────────── DOCX, Markdown, text: the document's own words, in order ───────────── */

function ReadingView({ source }: { source: OpenedSource }) {
  const blocks = useMemo(() => readingBlocks(source.passages, source.chunkId), [source]);
  const citedRef = useRef<HTMLElement | null>(null);

  // Straight to the passage, as if the document had been opened there.
  useEffect(() => {
    citedRef.current?.scrollIntoView({ block: "center" });
  }, [blocks]);

  // The first marked piece gets the scroll: a passage can start in the block before.
  const firstCited = useMemo(() => {
    for (const [b, block] of blocks.entries()) {
      const s = block.segments.findIndex((segment) => segment.cited);
      if (s >= 0) return `${b}:${s}`;
    }
    return null;
  }, [blocks]);

  return (
    <article className="reading">
      {blocks.map((block, b) => (
        <section key={block.id}>
          {block.heading && <h3>{block.heading.split(" > ").at(-1)}</h3>}
          <p>
            {block.segments.map((segment, i) => {
              if (!segment.cited) return <span key={i}>{segment.text}</span>;
              const ref = firstCited === `${b}:${i}` ? citedRef : undefined;
              return (
                <mark key={i} ref={ref} className="cited">
                  {segment.text}
                </mark>
              );
            })}
          </p>
        </section>
      ))}
    </article>
  );
}

/* ───────────── PDF: the real page, with the passage marked ───────────── */

function PdfView({ api, file, passage, startPage }: { api: Api; file: string; passage: string; startPage: number }) {
  const [pdf, setPdf] = useState<PdfDocument | null>(null);
  const [failed, setFailed] = useState(false);
  const [page, setPage] = useState(startPage);

  useEffect(() => {
    let cancelled = false;
    let task: ReturnType<Awaited<ReturnType<typeof loadPdfjs>>["getDocument"]> | null = null;
    (async () => {
      const lib = await loadPdfjs();
      const res = await api.request(file);
      if (!res.ok) throw new Error(`content ${res.status}`);
      if (cancelled) return;
      // pdf.js runs no script from the PDF: an uploaded file is untrusted.
      task = lib.getDocument({ data: new Uint8Array(await res.arrayBuffer()) });
      const opened = await task.promise;
      if (!cancelled) setPdf(opened);
    })().catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
      void task?.destroy(); // frees the worker's copy of the file
    };
  }, [api, file]);

  if (failed) return <p className="viewer-note">The PDF could not be shown. The passage is in the panel, and the file can be downloaded.</p>;
  if (!pdf) return <p className="viewer-note thinking">Opening the PDF…</p>;

  const pages = pdf.numPages;
  return (
    <div className="pdf">
      <div className="pdf-pages" role="group" aria-label="Pages">
        <button type="button" className="icon-btn" onClick={() => setPage((p) => p - 1)} disabled={page <= 1} aria-label="Previous page">
          <ChevronLeftIcon />
        </button>
        <span className="pdf-count">
          Page <b>{page}</b> of {pages}
        </span>
        <button type="button" className="icon-btn" onClick={() => setPage((p) => p + 1)} disabled={page >= pages} aria-label="Next page">
          <ChevronRightIcon />
        </button>
        {page !== startPage && (
          <button type="button" className="text-link quiet" onClick={() => setPage(startPage)}>
            Back to the passage
          </button>
        )}
      </div>
      <PdfPage key={page} pdf={pdf} number={page} passage={passage} cited={page === startPage} />
    </div>
  );
}

function PdfPage({ pdf, number, passage, cited }: { pdf: PdfDocument; number: number; passage: string; cited: boolean }) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  // "scanned": the page is an image with no text of its own, so there's nothing to mark.
  const [state, setState] = useState<"drawing" | "marked" | "unmarked" | "scanned">("drawing");

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    let cancelled = false;
    const cleanups: (() => void)[] = [];

    (async () => {
      const lib = await loadPdfjs();
      const page = await pdf.getPage(number);
      if (cancelled) return;
      // As wide as the pane allows, drawn at the screen's pixel density so text stays sharp.
      const unscaled = page.getViewport({ scale: 1 });
      const scale = Math.min(frame.clientWidth / unscaled.width, 2);
      const viewport = page.getViewport({ scale });
      const ratio = window.devicePixelRatio || 1;

      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width * ratio);
      canvas.height = Math.floor(viewport.height * ratio);
      canvas.style.width = `${viewport.width}px`;
      canvas.style.height = `${viewport.height}px`;
      const text = document.createElement("div");
      text.className = "textLayer";
      text.style.setProperty("--total-scale-factor", String(scale));
      text.style.setProperty("--scale-round-x", "1px");
      text.style.setProperty("--scale-round-y", "1px");
      frame.replaceChildren(canvas, text);
      frame.style.width = `${viewport.width}px`;
      frame.style.height = `${viewport.height}px`;

      const render = page.render({ canvas, viewport, transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0] });
      cleanups.push(() => render.cancel());
      await render.promise;

      const layer = new lib.TextLayer({ textContentSource: await page.getTextContent(), container: text, viewport });
      cleanups.push(() => layer.cancel());
      await layer.render();
      if (cancelled) return;

      if (layer.textContentItemsStr.join("").trim() === "") {
        setState("scanned");
        return;
      }
      const marked = markedItems(layer.textContentItemsStr, passage);
      layer.textDivs.forEach((div, i) => marked.has(i) && div.classList.add("cited"));
      setState(marked.size ? "marked" : "unmarked");
      const firstMarked = layer.textDivs.find((_, i) => marked.has(i));
      firstMarked?.scrollIntoView({ block: "center" });
    })().catch(() => undefined); // a cancelled render rejects; nothing to show for it

    return () => {
      cancelled = true;
      cleanups.forEach((stop) => stop());
    };
  }, [pdf, number, passage]);

  return (
    <>
      {/* Above the page, so it's read before the page, not found after scrolling past it. */}
      {state === "unmarked" && cited && <p className="viewer-note">The passage isn&apos;t marked on this page. Its exact place couldn&apos;t be found in the PDF&apos;s text.</p>}
      {state === "scanned" && cited && (
        <p className="viewer-note">This page is a scan. Atlas read its text from the image, so the passage can&apos;t be marked on it.</p>
      )}
      <div className="pdf-page" ref={frameRef} aria-label={`Page ${number}`} aria-busy={state === "drawing"} />
    </>
  );
}
