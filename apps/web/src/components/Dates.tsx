"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, type Api } from "@/lib/api";
import { browserTimeZone, exportProblem, groupEvents, when } from "@/lib/dates";
import type { CalendarState, ReturnTo } from "@/lib/calendar";
import type { AtlasDocument, DateExtraction, ProposedEvent } from "@/lib/types";
import { AlertIcon, CalendarIcon, DownloadIcon, EditIcon, SyncIcon } from "./Icons";

const POLL_MS = 3_000;

type Loaded = { extraction: DateExtraction | null; events: ProposedEvent[] };

// Dates read from one document, for the person's own calendar (ADR-057): Atlas proposes
// events, each with the words it came from; the person ticks the ones to keep, corrects
// any, and downloads them as a calendar file.
export function DatesPage({ api, path, document }: { api: Api; path: string; document: AtlasDocument }) {
  const [data, setData] = useState<Loaded | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    () =>
      api.json<Loaded>(path).then(
        (d) => (setData(d), setNotice(null)), // a failed look clears once one gets through
        (err: unknown) => setNotice(err instanceof ApiError ? err.message : "Could not reach the server."),
      ),
    [api, path],
  );

  useEffect(() => {
    let cancelled = false;
    api.json<Loaded>(path).then(
      (d) => !cancelled && setData(d),
      () => !cancelled && setNotice("Could not reach the server."),
    );
    return () => {
      cancelled = true;
    };
  }, [api, path]);

  // While the worker reads, look again every few seconds.
  const reading = data?.extraction?.status === "queued" || data?.extraction?.status === "reading";
  useEffect(() => {
    if (!reading) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [reading, load]);

  async function read() {
    const approved = data?.events.filter((e) => e.status === "approved").length ?? 0;
    if (approved > 0 && !window.confirm("Read the document again? The events below, and the ones you ticked, are replaced by the new reading.")) return;
    setBusy(true);
    setNotice(null);
    try {
      const fresh = await api.json<Loaded>(path, { method: "POST", body: JSON.stringify({ timeZone: browserTimeZone() }) });
      setData((d) => ({ extraction: fresh.extraction, events: d?.events ?? [] }));
    } catch (err) {
      setNotice(err instanceof ApiError ? err.message : "Could not reach the server.");
    }
    setBusy(false);
  }

  if (!data) {
    return <div className="thread docs-page">{notice ? <Notice text={notice} /> : <p className="docs-none thinking">Loading…</p>}</div>;
  }

  const { extraction, events } = data;
  return (
    <div className="thread docs-page dates-page">
      {notice && <Notice text={notice} />}

      {!extraction && (
        <section className="dates-intro">
          <CalendarIcon size={20} />
          <h2>Turn {document.name} into calendar events</h2>
          <p>
            Atlas reads the document for classes, deadlines, exams and meetings, and shows each one with the words it came from. You
            choose which to keep, correct any, and download them for Google Calendar, Apple Calendar or Outlook.
          </p>
          <button type="button" className="btn btn-primary" onClick={() => void read()} disabled={busy}>
            <CalendarIcon />
            Find dates
          </button>
          <p className="fine">Only you see what it finds. Times are read as {browserTimeZone().replaceAll("_", " ")} time.</p>
        </section>
      )}

      {extraction && reading && (
        <p className="dates-reading thinking" role="status">
          Reading {document.name} for dates. This takes up to a minute.
        </p>
      )}

      {extraction?.status === "failed" && (
        <div className="dates-failed">
          <Notice
            text={
              extraction.failureReason === "too_long"
                ? "The document is too long to read for dates in one go. Split it into smaller files."
                : "Reading the dates kept failing. Try again in a moment."
            }
          />
          {extraction.failureReason !== "too_long" && (
            <button type="button" className="btn btn-secondary" onClick={() => void read()} disabled={busy}>
              <SyncIcon />
              Try again
            </button>
          )}
        </div>
      )}

      {extraction?.status === "ready" && (
        <Review api={api} path={path} document={document} extraction={extraction} events={events} onChange={setData} onReadAgain={() => void read()} busy={busy} />
      )}
    </div>
  );
}

function Notice({ text }: { text: string }) {
  return (
    <div className="notice" role="alert">
      <AlertIcon />
      <span>{text}</span>
    </div>
  );
}

function Review({
  api,
  path,
  document,
  extraction,
  events,
  onChange,
  onReadAgain,
  busy,
}: {
  api: Api;
  path: string;
  document: AtlasDocument;
  extraction: DateExtraction;
  events: ProposedEvent[];
  onChange: (data: Loaded) => void;
  onReadAgain: () => void;
  busy: boolean;
}) {
  const [notice, setNotice] = useState<string | null>(null);
  const { weekly, dated } = groupEvents(events);
  const approved = events.filter((e) => e.status === "approved");
  const problem = exportProblem(extraction, events);
  const fail = (err: unknown) => setNotice(err instanceof ApiError ? err.message : "Could not reach the server.");

  async function setStatus(ids: string[], status: ProposedEvent["status"]) {
    onChange({ extraction, events: events.map((e) => (ids.includes(e.id) ? { ...e, status } : e)) }); // at once; undone if refused
    try {
      await api.json(`${path}/events/status`, { method: "POST", body: JSON.stringify({ ids, status }) });
    } catch (err) {
      onChange({ extraction, events });
      fail(err);
    }
  }

  async function saveTerm(term: { termStart: string | null; termEnd: string | null }) {
    try {
      const { extraction: saved } = await api.json<{ extraction: DateExtraction }>(`${path}/term`, { method: "PUT", body: JSON.stringify(term) });
      onChange({ extraction: saved, events });
      setNotice(null);
    } catch (err) {
      fail(err);
    }
  }

  async function saveEvent(id: string, values: Partial<ProposedEvent>): Promise<boolean> {
    try {
      const { event } = await api.json<{ event: ProposedEvent }>(`${path}/events/${id}`, { method: "PATCH", body: JSON.stringify(values) });
      onChange({ extraction, events: events.map((e) => (e.id === id ? event : e)) });
      setNotice(null);
      return true;
    } catch (err) {
      fail(err);
      return false;
    }
  }

  async function download() {
    const res = await api.request(`${path}/calendar.ics`).catch(() => null);
    if (!res?.ok) {
      const body = (await res?.json().catch(() => null)) as { error?: { message?: string } } | null;
      return setNotice(body?.error?.message ?? "The calendar file could not be made.");
    }
    const url = URL.createObjectURL(await res.blob());
    const name = `${document.name.replace(/\.[^.]+$/, "") || "dates"} - dates.ics`;
    Object.assign(window.document.createElement("a"), { href: url, download: name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }

  const allTicked = events.length > 0 && approved.length === events.length;
  return (
    <>
      <div className="dates-summary">
        <p>
          {events.length === 0
            ? "No dates were found in this document."
            : `${events.length} ${events.length === 1 ? "event" : "events"} found. Tick the ones to add to your calendar.`}
          {extraction.dropped > 0 &&
            ` ${extraction.dropped} more ${extraction.dropped === 1 ? "was" : "were"} left out: Atlas couldn't point to where the document says ${extraction.dropped === 1 ? "it" : "them"}.`}
        </p>
        <button type="button" className="text-link quiet" onClick={onReadAgain} disabled={busy}>
          Read again
        </button>
      </div>

      {notice && <Notice text={notice} />}

      {weekly.length > 0 && <Term extraction={extraction} onSave={(t) => void saveTerm(t)} />}

      {events.length > 0 && (
        <label className="dates-all">
          <input
            type="checkbox"
            checked={allTicked}
            onChange={() => void setStatus(events.map((e) => e.id), allTicked ? "proposed" : "approved")}
          />
          {allTicked ? "Untick all" : "Tick all"}
        </label>
      )}

      {weekly.length > 0 && (
        <section aria-labelledby="dates-weekly">
          <h2 id="dates-weekly" className="dates-heading">Every week</h2>
          <ul className="dates-list">
            {weekly.map((e) => (
              <EventRow key={e.id} event={e} onTick={(on) => void setStatus([e.id], on ? "approved" : "proposed")} onSave={saveEvent} />
            ))}
          </ul>
        </section>
      )}

      {dated.length > 0 && (
        <section aria-labelledby="dates-dated">
          <h2 id="dates-dated" className="dates-heading">Dates</h2>
          <ul className="dates-list">
            {dated.map((e) => (
              <EventRow key={e.id} event={e} onTick={(on) => void setStatus([e.id], on ? "approved" : "proposed")} onSave={saveEvent} />
            ))}
          </ul>
        </section>
      )}

      {events.length > 0 && (
        <Export
          api={api}
          path={path}
          extraction={extraction}
          approved={approved.length}
          problem={problem}
          onDownload={() => void download()}
          onSent={(saved) => onChange({ extraction: saved, events })}
          documentName={document.name}
        />
      )}
    </>
  );
}

// When the term runs: where a weekly class starts and stops repeating.
function Term({ extraction, onSave }: { extraction: DateExtraction; onSave: (term: { termStart: string | null; termEnd: string | null }) => void }) {
  const [start, setStart] = useState(extraction.termStart ?? "");
  const [end, setEnd] = useState(extraction.termEnd ?? "");
  const save = (next: { start: string; end: string }) => {
    if (next.start && next.end && next.end < next.start) return; // the server would refuse it too; wait for the other date
    onSave({ termStart: next.start || null, termEnd: next.end || null });
  };
  return (
    <fieldset className="dates-term">
      <legend>Term</legend>
      <label>
        Starts
        <input type="date" className="field" value={start} onChange={(e) => setStart(e.target.value)} onBlur={() => save({ start, end })} />
      </label>
      <label>
        Ends
        <input type="date" className="field" value={end} min={start || undefined} onChange={(e) => setEnd(e.target.value)} onBlur={() => save({ start, end })} />
      </label>
      <p className="fine">Weekly classes start on the first matching day and repeat until the term ends.</p>
    </fieldset>
  );
}

const CONFIDENCE: Record<ProposedEvent["confidence"], string | null> = {
  high: null,
  medium: "Check this: partly inferred",
  low: "Unsure: check it against the document",
};

function EventRow({
  event,
  onTick,
  onSave,
}: {
  event: ProposedEvent;
  onTick: (on: boolean) => void;
  onSave: (id: string, values: Partial<ProposedEvent>) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const ticked = event.status === "approved";
  const flag = CONFIDENCE[event.confidence];

  if (editing) return <EventForm event={event} onDone={() => setEditing(false)} onSave={onSave} />;
  return (
    <li className={ticked ? "date-row is-ticked" : "date-row"}>
      <input type="checkbox" checked={ticked} onChange={(e) => onTick(e.target.checked)} aria-label={`Add ${event.title} to the calendar`} />
      <div className="date-main">
        <b>{event.title}</b>
        <span className="date-when">
          {when(event)}
          {event.location && <> · {event.location}</>}
        </span>
        {flag && <span className={`date-flag is-${event.confidence}`}>{flag}</span>}
        <q className="date-quote">{event.quote}</q>
      </div>
      <button type="button" className="icon-btn" onClick={() => setEditing(true)} aria-label={`Edit ${event.title}`} title="Edit">
        <EditIcon />
      </button>
    </li>
  );
}

function EventForm({ event, onDone, onSave }: { event: ProposedEvent; onDone: () => void; onSave: (id: string, values: Partial<ProposedEvent>) => Promise<boolean> }) {
  const [title, setTitle] = useState(event.title);
  const [date, setDate] = useState(event.date ?? "");
  const [startTime, setStartTime] = useState(event.startTime ?? "");
  const [endTime, setEndTime] = useState(event.endTime ?? "");
  const [location, setLocation] = useState(event.location ?? "");
  const [saving, setSaving] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    const ok = await onSave(event.id, {
      title: title.trim(),
      // A weekly class with only a weekday keeps it: its date comes from the term.
      ...(event.date || date ? { date: date || null } : {}),
      startTime: startTime || null,
      endTime: startTime ? endTime || null : null,
      location: location.trim() || null,
    });
    setSaving(false);
    if (ok) onDone();
  }

  return (
    <li className="date-row is-editing">
      <form className="date-form" onSubmit={(e) => void submit(e)}>
        <label className="wide">
          Title
          <input className="field" value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={200} autoFocus />
        </label>
        {!(event.weekday && !event.date) && (
          <label>
            Date
            <input type="date" className="field" value={date} onChange={(e) => setDate(e.target.value)} required />
          </label>
        )}
        <label>
          Starts
          <input type="time" className="field" value={startTime} onChange={(e) => setStartTime(e.target.value)} />
        </label>
        <label>
          Ends
          <input type="time" className="field" value={endTime} min={startTime || undefined} onChange={(e) => setEndTime(e.target.value)} disabled={!startTime} />
        </label>
        <label className="wide">
          Place
          <input className="field" value={location} onChange={(e) => setLocation(e.target.value)} maxLength={200} />
        </label>
        <q className="date-quote wide">{event.quote}</q>
        <div className="date-form-actions wide">
          <button type="submit" className="btn btn-primary" disabled={saving || !title.trim()}>
            Save
          </button>
          <button type="button" className="btn btn-quiet" onClick={onDone}>
            Cancel
          </button>
        </div>
      </form>
    </li>
  );
}

// Where the approved events go (ADR-058): straight into Google Calendar, in a calendar Atlas
// makes for this document, or into a calendar file for any other calendar.
function Export({
  api,
  path,
  extraction,
  approved,
  problem,
  onDownload,
  onSent,
  documentName,
}: {
  api: Api;
  path: string;
  documentName: string;
  extraction: DateExtraction;
  approved: number;
  problem: string | null;
  onDownload: () => void;
  onSent: (extraction: DateExtraction) => void;
}) {
  const [google, setGoogle] = useState<CalendarState | null>(null);
  const [sending, setSending] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.json<CalendarState>("/connectors/google-calendar").then(
      (state) => !cancelled && setGoogle(state),
      () => !cancelled && setGoogle({ available: false, connection: null }),
    );
    return () => {
      cancelled = true;
    };
  }, [api]);

  // Google sends the person back to these dates, via the hash (see ChatApp).
  async function connect() {
    setError(null);
    const m = /organizations\/([^/]+)\/workspaces\/([^/]+)\/documents\/([^/]+)\/dates/.exec(path);
    const returnTo: ReturnTo | undefined = m ? { organizationId: m[1]!, workspaceId: m[2]!, documentId: m[3]! } : undefined;
    try {
      const { url } = await api.json<{ url: string }>("/connectors/google-calendar/connect", { method: "POST", body: JSON.stringify({ returnTo }) });
      window.location.assign(url);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not reach the server.");
    }
  }

  async function send() {
    setSending(true);
    setError(null);
    setDone(null);
    try {
      const result = await api.json<{ extraction: DateExtraction; sent: number; removed: number }>(`${path}/google`, { method: "POST" });
      onSent(result.extraction);
      const removed = result.removed > 0 ? `, and removed ${result.removed} you unticked` : "";
      setDone(`${result.sent} ${result.sent === 1 ? "event is" : "events are"} in Google Calendar${removed}.`);
    } catch (err) {
      if (err instanceof ApiError && err.code === "CALENDAR_ACCESS_REVOKED") setGoogle((g) => g && g.connection && { ...g, connection: { ...g.connection, status: "needs_reconnect" } });
      setError(err instanceof ApiError ? err.message : "Could not reach the server.");
    }
    setSending(false);
  }

  const connection = google?.connection ?? null;
  const ready = connection?.status === "active";
  const inGoogle = extraction.googleCalendar !== null;
  const count = approved > 0 ? ` (${approved})` : "";

  return (
    <div className="dates-export">
      <div className="dates-export-actions">
        {google?.available &&
          (ready ? (
            <button type="button" className="btn btn-primary" onClick={() => void send()} disabled={problem !== null || sending}>
              <CalendarIcon />
              {sending ? "Sending…" : `${inGoogle ? "Update" : "Add to"} Google Calendar${count}`}
            </button>
          ) : (
            <button type="button" className="btn btn-primary" onClick={() => void connect()} disabled={problem !== null}>
              <CalendarIcon />
              {connection ? "Connect Google Calendar again" : "Connect Google Calendar"}
            </button>
          ))}
        <button type="button" className={google?.available ? "btn btn-secondary" : "btn btn-primary"} onClick={onDownload} disabled={problem !== null}>
          <DownloadIcon />
          Download calendar file{google?.available ? "" : count}
        </button>
      </div>
      {error && <Notice text={error} />}
      <p className="fine" role="status">
        {problem ??
          done ??
          (ready
            ? inGoogle
              ? `In its own calendar, "${calendarName(documentName)}", in ${connection.googleEmail}. Sending again brings it in line with what's ticked.`
              : `Atlas makes a calendar for this document in ${connection.googleEmail}, and changes only that calendar.`
            : google?.available
              ? connection
                ? "Google stopped accepting Atlas's access. Connect again to send events."
                : "Atlas asks Google only to make calendars of its own and add events to them. It can't see your other events."
              : "Open the file to add the events to Google Calendar, Apple Calendar or Outlook.")}
        {done && (
          <>
            {" "}
            <a className="text-link" href="https://calendar.google.com/" target="_blank" rel="noreferrer">
              Open Google Calendar
            </a>
          </>
        )}
      </p>
    </div>
  );
}

// The calendar's name in Google, as the API names it (dates/googleSync.ts).
const calendarName = (documentName: string) => `${documentName.replace(/\.[^.]+$/, "") || documentName} (Atlas)`;
