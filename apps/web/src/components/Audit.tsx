"use client";

import { useCallback, useEffect, useState } from "react";
import type { Api } from "@/lib/api";
import { AUDIT_FILTERS, chainSummary, describeEvent } from "@/lib/audit";
import { dateLabel } from "@/lib/dateGroups";
import type { AuditEvent, ChainCheck, Organization } from "@/lib/types";
import { AlertIcon, HistoryIcon, MenuIcon, ShieldIcon } from "./Icons";

const PAGE = 50;
type Filter = (typeof AUDIT_FILTERS)[number]["id"];

/* ───────────── State ───────────── */

export function useAudit(api: Api, org: Organization | null) {
  // Which organization the answer is for, so switching organizations never shows a stale yes.
  const [access, setAccess] = useState<{ orgId: string; allowed: boolean } | null>(null);
  const allowed = !!org && access?.orgId === org.id && access.allowed;
  const [filter, setFilter] = useState<Filter>("");
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [check, setCheck] = useState<ChainCheck | null>(null);
  const [checking, setChecking] = useState(false);

  // Whether to offer the view at all: only to people whose role has audit.read.
  useEffect(() => {
    if (!org) return;
    let cancelled = false;
    api
      .json<{ permissions: string[] }>(`/organizations/${org.id}`)
      .then(({ permissions }) => !cancelled && setAccess({ orgId: org.id, allowed: permissions.includes("audit.read") }))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [api, org]);

  const fetchPage = useCallback(
    async (f: Filter, before: number | null) => {
      if (!org) return;
      const q = new URLSearchParams({ limit: String(PAGE) });
      if (f) q.set("action", f);
      if (before) q.set("before", String(before));
      setLoading(true);
      setError(null);
      try {
        const data = await api.json<{ events: AuditEvent[]; nextBefore: number | null }>(`/organizations/${org.id}/audit?${q}`);
        setEvents((current) => (before ? [...current, ...data.events] : data.events));
        setNextBefore(data.nextBefore);
        setLoaded(true);
      } catch {
        setError("The audit log could not be loaded. Try again in a moment.");
      } finally {
        setLoading(false);
      }
    },
    [api, org],
  );

  return {
    allowed,
    filter,
    events,
    nextBefore,
    loaded,
    loading,
    error,
    check,
    checking,
    // Every time the view opens: there may be new events since.
    load: () => fetchPage(filter, null),
    choose: (f: Filter) => {
      setFilter(f);
      setEvents([]);
      setLoaded(false);
      return fetchPage(f, null);
    },
    more: () => nextBefore && fetchPage(filter, nextBefore),
    verify: async () => {
      if (!org) return;
      setChecking(true);
      try {
        setCheck(await api.json<ChainCheck>(`/organizations/${org.id}/audit/verify`));
      } catch {
        setError("The check could not run. Try again in a moment.");
      } finally {
        setChecking(false);
      }
    },
  };
}

export type AuditState = ReturnType<typeof useAudit>;

/* ───────────── Sidebar ───────────── */

export function AuditFilters({ state, onPicked }: { state: AuditState; onPicked: () => void }) {
  return (
    <div className="history">
      <section className="group" aria-labelledby="g-audit">
        <h2 id="g-audit">Show</h2>
        <ul>
          {AUDIT_FILTERS.map((f) => (
            <li key={f.id} className={f.id === state.filter ? "convo active" : "convo"}>
              <button
                type="button"
                className="open"
                onClick={() => {
                  if (f.id !== state.filter) void state.choose(f.id);
                  onPicked();
                }}
                aria-current={f.id === state.filter ? "page" : undefined}
              >
                {f.label}
              </button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

/* ───────────── Main column ───────────── */

const timeOf = (iso: string) => new Date(iso).toLocaleTimeString("en", { hour: "2-digit", minute: "2-digit" });
const fullTime = (iso: string) => new Date(iso).toLocaleString("en", { dateStyle: "medium", timeStyle: "medium" });

export function AuditMain({ state, org, onOpenNav }: { state: AuditState; org: Organization; onOpenNav: () => void }) {
  const { events, loaded, loading, error, check, checking, filter } = state;
  const label = AUDIT_FILTERS.find((f) => f.id === filter)?.label ?? "All activity";

  // Day headings, in the order the API sends (newest first).
  const days: { label: string; items: AuditEvent[] }[] = [];
  for (const e of events) {
    const day = dateLabel(e.occurredAt);
    const last = days.at(-1);
    if (last?.label === day) last.items.push(e);
    else days.push({ label: day, items: [e] });
  }

  return (
    <main className="chat docs">
      <header className="chat-bar">
        <button type="button" className="icon-btn mobile" onClick={onOpenNav} aria-label="Show filters">
          <MenuIcon />
        </button>
        <h1 className="title">Audit log</h1>
        <button type="button" className="btn btn-quiet" onClick={() => void state.verify()} disabled={checking} aria-busy={checking}>
          <ShieldIcon />
          {checking ? "Checking…" : "Verify"}
        </button>
      </header>

      <div className="thread docs-page">
        <p className="docs-meta">
          Every change in {org.name}: who made it, when and from where. Entries cannot be edited or removed.
        </p>

        {check && (
          <p className={check.valid ? "audit-check" : "notice"} role="status">
            {check.valid ? <ShieldIcon /> : <AlertIcon />}
            <span>{chainSummary(check)}</span>
          </p>
        )}
        {error && (
          <div className="notice" role="alert">
            <AlertIcon />
            <p>{error}</p>
          </div>
        )}

        {loaded && events.length === 0 && (
          <p className="docs-none">{filter ? `Nothing under ${label} yet.` : "Nothing has been recorded yet."}</p>
        )}

        {days.map((day) => (
          <section key={day.label} className="audit-day" aria-label={day.label}>
            <h2>{day.label}</h2>
            <ol className="doc-list audit-list">
              {day.items.map((e) => (
                <li key={e.id} className="audit-row">
                  <p className="audit-what">
                    {describeEvent(e).map((part, i) => (typeof part === "string" ? part : <b key={i}>{part.name}</b>))}
                  </p>
                  <p className="audit-facts">
                    <time dateTime={e.occurredAt} title={fullTime(e.occurredAt)}>
                      {timeOf(e.occurredAt)}
                    </time>
                    {e.ip && <span title="IP address">{e.ip}</span>}
                    <span className="seq">#{e.seq}</span>
                  </p>
                </li>
              ))}
            </ol>
          </section>
        ))}

        {state.nextBefore && (
          <button type="button" className="btn btn-quiet audit-more" onClick={() => void state.more()} disabled={loading}>
            <HistoryIcon />
            {loading ? "Loading…" : "Show older"}
          </button>
        )}
      </div>
    </main>
  );
}
