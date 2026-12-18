"use client";

import { useEffect, useState } from "react";
import { ApiError, type Api } from "@/lib/api";
import { isSheetName, openLabel } from "@/lib/documents";
import type { Calculation } from "@/lib/types";
import { parseTextTable, type OpenedSource } from "@/lib/sourceView";
import { CalculationView } from "./CalculationView";
import { DocumentTable, DocumentView } from "./DocumentView";
import { BackIcon, CloseIcon, DocumentIcon, DownloadIcon, ExpandIcon } from "./Icons";
import { SheetPassage } from "./SheetView";

export interface ShownSource {
  number: number;
  chunkId: string | null; // what "Open in document" asks for; null when the source is gone
  // null: the document was deleted, or the person can no longer see it (ADR-014)
  document: { name: string } | null;
  section: string | null;
  page: number | null;
  calculation?: Calculation | null; // worked out from a whole spreadsheet, not a passage (ADR-062)
  text: string | null; // only once the answer is saved; the stream sends where, not what
}

interface Props {
  source: ShownSource;
  api: Api;
  orgId: string;
  onClose: () => void;
}

type Opened = { state: "loading" } | { state: "open"; source: OpenedSource } | { state: "gone" } | { state: "failed" };

export function SourcePanel({ source, api, orgId, onClose }: Props) {
  // The passage alone, or opened in its whole document (ADR-040).
  const [opened, setOpened] = useState<Opened | null>(null);

  // Escape steps back: from the document to the passage, then closes the sheet.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (opened) setOpened(null);
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, opened]);

  async function openDocument() {
    if (!source.chunkId) return;
    setOpened({ state: "loading" });
    try {
      const found = await api.json<OpenedSource>(`/organizations/${orgId}/sources/${source.chunkId}`);
      setOpened({ state: "open", source: found });
    } catch (err) {
      setOpened({ state: err instanceof ApiError && err.status === 404 ? "gone" : "failed" });
    }
  }

  async function download(doc: OpenedSource["document"]) {
    // A link cannot carry the access token, so fetch the file and hand it to the browser.
    const res = await api.request(`/organizations/${orgId}/workspaces/${doc.workspace.id}/documents/${doc.id}/content`).catch(() => null);
    if (!res?.ok) return;
    const url = URL.createObjectURL(await res.blob());
    Object.assign(document.createElement("a"), { href: url, download: doc.name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }

  if (opened) {
    const doc = opened.state === "open" ? opened.source.document : null;
    return (
      <aside className="sheet is-document" aria-label={`Source ${source.number} in ${source.document?.name ?? "its document"}`}>
        <div className="sheet-bar">
          <button type="button" className="icon-btn" onClick={() => setOpened(null)} aria-label="Back to the passage" title="Back to the passage">
            <BackIcon />
          </button>
          <span className="label doc-title">
            <span className="cite" aria-hidden="true">
              {source.number}
            </span>
            <span className="name">{source.document?.name}</span>
            {doc && <span className="where">{doc.workspace.name}</span>}
          </span>
          {doc && (
            <button type="button" className="icon-btn" onClick={() => void download(doc)} aria-label={`Download ${doc.name}`} title="Download original">
              <DownloadIcon />
            </button>
          )}
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close source">
            <CloseIcon />
          </button>
        </div>
        <div className="sheet-body viewer">
          {opened.state === "loading" && <p className="viewer-note thinking">Opening the document…</p>}
          {opened.state === "gone" && <p className="viewer-note">This source was deleted, or you no longer have access to it.</p>}
          {opened.state === "failed" && <p className="viewer-note">The document could not be opened. Try again in a moment.</p>}
          {opened.state === "open" && <DocumentView api={api} orgId={orgId} source={opened.source} />}
        </div>
      </aside>
    );
  }

  const table = source.text ? parseTextTable(source.text) : null;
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
                {source.calculation ? <p>Worked out by Atlas</p> : source.section && <p>{source.section}</p>}
              </div>
            </div>
            {source.page && (
              <dl className="meta">
                <dt>Page</dt>
                <dd>{source.page}</dd>
              </dl>
            )}
            {source.calculation ? (
              <CalculationView calculation={source.calculation} />
            ) : source.text ? (
              <>
                <p className="passage-label">Passage used in the answer</p>
                {isSheetName(source.document.name) ? (
                  <SheetPassage text={source.text} />
                ) : table ? (
                  <DocumentTable {...table} />
                ) : (
                  <blockquote className="passage">{source.text}</blockquote>
                )}
              </>
            ) : (
              <p className="pending thinking">The passage appears here when the answer is finished.</p>
            )}
            {source.chunkId && (
              <button type="button" className="btn btn-secondary open-doc" onClick={() => void openDocument()}>
                <ExpandIcon />
                {openLabel(source)}
              </button>
            )}
          </>
        ) : (
          <p className="gone">This source was deleted, or you no longer have access to it.</p>
        )}
      </div>
    </aside>
  );
}
