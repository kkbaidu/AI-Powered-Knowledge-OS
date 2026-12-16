"use client";

import { useCallback, useEffect, useState } from "react";
import type { Api } from "@/lib/api";
import { PERIODS, REASON_LABEL, share, timeAgo, VERDICT_LABEL, type FlaggedAnswer, type QualityReport } from "@/lib/feedback";
import { searchedLabel } from "@/lib/grounding";
import type { Organization } from "@/lib/types";
import { AlertIcon, DocumentIcon, MenuIcon } from "./Icons";

type Days = (typeof PERIODS)[number]["days"];

/* ───────────── State ───────────── */

export function useQuality(api: Api, org: Organization | null) {
  // Which organization the answer is for, so switching organizations never shows a stale yes.
  const [access, setAccess] = useState<{ orgId: string; allowed: boolean } | null>(null);
  const allowed = !!org && access?.orgId === org.id && access.allowed;
  const [days, setDays] = useState<Days>(30);
  const [report, setReport] = useState<QualityReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Whether to offer the page at all: only to people whose role has quality.read.
  useEffect(() => {
    if (!org) return;
    let cancelled = false;
    api
      .json<{ permissions: string[] }>(`/organizations/${org.id}`)
      .then(({ permissions }) => !cancelled && setAccess({ orgId: org.id, allowed: permissions.includes("quality.read") }))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [api, org]);

  const fetchReport = useCallback(
    async (d: Days) => {
      if (!org) return;
      setLoading(true);
      setError(null);
      try {
        setReport(await api.json<QualityReport>(`/organizations/${org.id}/quality?days=${d}`));
      } catch {
        setError("The quality report could not be loaded. Try again in a moment.");
      } finally {
        setLoading(false);
      }
    },
    [api, org],
  );

  return {
    allowed,
    days,
    report,
    loading,
    error,
    // Every time the page opens: there may be new flags since.
    load: () => fetchReport(days),
    choose: (d: Days) => {
      setDays(d);
      return fetchReport(d);
    },
  };
}

export type QualityState = ReturnType<typeof useQuality>;

/* ───────────── Sidebar ───────────── */

export function QualityPeriods({ state, onPicked }: { state: QualityState; onPicked: () => void }) {
  return (
    <div className="history">
      <section className="group" aria-labelledby="g-quality">
        <h2 id="g-quality">Answers from</h2>
        <ul>
          {PERIODS.map((p) => (
            <li key={p.days} className={p.days === state.days ? "convo active" : "convo"}>
              <button
                type="button"
                className="open"
                onClick={() => {
                  if (p.days !== state.days) void state.choose(p.days);
                  onPicked();
                }}
                aria-current={p.days === state.days ? "page" : undefined}
              >
                {p.label}
              </button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

/* ───────────── Main column ───────────── */

const fullTime = (iso: string) => new Date(iso).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" });

export function QualityMain({ state, org, onOpenNav }: { state: QualityState; org: Organization; onOpenNav: () => void }) {
  const { report, loading, error, days } = state;
  const period = PERIODS.find((p) => p.days === days)!.label.toLowerCase();
  const s = report?.summary;

  return (
    <main className="chat docs">
      <header className="chat-bar">
        <button type="button" className="icon-btn mobile" onClick={onOpenNav} aria-label="Show periods">
          <MenuIcon />
        </button>
        <h1 className="title">Answer quality</h1>
      </header>

      <div className="thread docs-page" aria-busy={loading}>
        <p className="docs-meta">
          How answers in {org.name} held up over the {period}. Nobody is named: not who asked, and not who flagged.
        </p>

        {error && (
          <div className="notice" role="alert">
            <AlertIcon />
            <p>{error}</p>
          </div>
        )}
        {!report && loading && <p className="docs-none">Loading…</p>}

        {s && (
          <p className="quality-summary">
            <span>
              <b>{s.answers}</b> {s.answers === 1 ? "answer" : "answers"}
            </span>
            <span>
              <b>{s.flagged}</b> flagged{s.answers > 0 && <em> ({share(s.flagged, s.answers)})</em>}
            </span>
            <span>
              <b>{s.helpful}</b> marked good
            </span>
            <span>
              <b>{s.notFound}</b> not found
            </span>
          </p>
        )}

        {report && (
          <section className="ws-section" aria-labelledby="q-flagged">
            <h2 id="q-flagged">Flagged answers</h2>
            <p>Answers people marked as wrong, newest first. Open the documents they cite to fix what they say.</p>
            {report.flagged.length === 0 ? (
              <p className="ws-none docs-none">No answers were flagged in the {period}.</p>
            ) : (
              <ol className="doc-list quality-list">
                {report.flagged.map((f) => (
                  <FlaggedRow key={f.messageId} item={f} />
                ))}
              </ol>
            )}
          </section>
        )}

        {report && (
          <section className="ws-section" aria-labelledby="q-unanswered">
            <h2 id="q-unanswered">Questions your documents couldn&apos;t answer</h2>
            <p>Most asked first. Adding a document that answers one helps everyone who asks it next.</p>
            {report.unanswered.length === 0 ? (
              <p className="ws-none docs-none">Every question in the {period} found an answer.</p>
            ) : (
              <ol className="doc-list quality-list">
                {report.unanswered.map((q) => (
                  <li key={q.question} className="quality-row">
                    <p className="quality-question">{q.question}</p>
                    <p className="audit-facts">
                      <span>{q.count === 1 ? "Asked once" : `Asked ${q.count} times`}</span>
                      <time dateTime={q.lastAskedAt} title={fullTime(q.lastAskedAt)}>
                        {q.count === 1 ? "" : "last "}
                        {timeAgo(q.lastAskedAt)}
                      </time>
                      {q.searched.length > 0 && (
                        <span title={q.searched.map((w) => w.name).join(", ")}>Searched {searchedLabel(q.searched)}</span>
                      )}
                    </p>
                  </li>
                ))}
              </ol>
            )}
          </section>
        )}
      </div>
    </main>
  );
}

function FlaggedRow({ item }: { item: FlaggedAnswer }) {
  const [open, setOpen] = useState(false);
  const id = `answer-${item.messageId}`;
  return (
    <li className="quality-row">
      <p className="quality-question">{item.question ?? "The question is no longer available"}</p>
      <p className="audit-facts">
        <span className="quality-reason">{item.reason ? REASON_LABEL[item.reason] : "No reason given"}</span>
        <time dateTime={item.flaggedAt} title={fullTime(item.flaggedAt)}>
          {timeAgo(item.flaggedAt)}
        </time>
        {item.verdict && <span>{VERDICT_LABEL[item.verdict]}</span>}
      </p>
      {item.comment && <p className="quality-comment">“{item.comment}”</p>}
      {item.documents.length > 0 && (
        <p className="quality-docs">
          <DocumentIcon size={14} />
          <span>Cites {item.documents.map((d) => d.name).join(", ")}</span>
        </p>
      )}
      <button type="button" className="text-link quiet" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        {open ? "Hide the answer" : "Show the answer"}
      </button>
      {open && (
        <p id={id} className="quality-answer">
          {item.answer}
        </p>
      )}
    </li>
  );
}
