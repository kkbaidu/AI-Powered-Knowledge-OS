"use client";

import { useEffect, useState, type FormEvent } from "react";
import type { CalendarState } from "@/lib/calendar";
import { ApiError, type Api } from "@/lib/api";
import { AlertIcon, DownloadIcon, MenuIcon } from "./Icons";

export interface AccountUser {
  email: string;
  displayName: string | null;
  emailSignIn: boolean;
}

interface Props {
  api: Api;
  me: AccountUser;
  // The account is gone: back to the sign-in page.
  onDeleted: () => void;
}

/* ───────────── The account view, inside the app ───────────── */

export function AccountMain({ onOpenNav, ...props }: Props & { onOpenNav: () => void }) {
  return (
    <main className="chat docs">
      <header className="chat-bar">
        <button type="button" className="icon-btn mobile" onClick={onOpenNav} aria-label="Show navigation">
          <MenuIcon />
        </button>
        <h1 className="title">Your account</h1>
      </header>
      <div className="thread docs-page">
        <p className="docs-meta">
          Signed in as <b>{props.me.email}</b>
          {props.me.displayName && <> ({props.me.displayName})</>}.
        </p>
        <GoogleCalendar api={props.api} />
        <ExportData api={props.api} />
        <DeleteAccount {...props} />
      </div>
    </main>
  );
}

/* ───────────── The same, for someone with no organization ───────────── */

export function AccountPage({ onBack, ...props }: Props & { onBack: () => void }) {
  return (
    <main className="login account-page">
      <div>
        <ExportData api={props.api} />
        <DeleteAccount {...props} />
        <p className="fine">
          <button type="button" className="text-link" onClick={onBack}>
            Back
          </button>
        </p>
      </div>
    </main>
  );
}

// The person's Google Calendar connection (ADR-058). Connecting happens where it's needed,
// beside a document's dates; this is where to see it and end it. Hidden when the server
// has no Google set up.
function GoogleCalendar({ api }: { api: Api }) {
  const [state, setState] = useState<CalendarState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.json<CalendarState>("/connectors/google-calendar").then(
      (s) => !cancelled && setState(s),
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [api]);

  async function disconnect() {
    if (!window.confirm("Disconnect Google Calendar? Atlas stops adding events. The calendars it made stay in Google Calendar, for you to keep or delete.")) return;
    setBusy(true);
    setError(null);
    try {
      await api.json("/connectors/google-calendar", { method: "DELETE" });
      setState((s) => s && { ...s, connection: null });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not reach the server.");
    }
    setBusy(false);
  }

  if (!state?.available) return null;
  const { connection } = state;
  return (
    <section className="ws-section" aria-labelledby="account-calendar-h">
      <h2 id="account-calendar-h">Google Calendar</h2>
      <p className="ws-none">
        {connection
          ? connection.status === "active"
            ? <>Connected to <b>{connection.googleEmail}</b>. Atlas adds dates from documents to calendars of its own there, and can&apos;t see your other events.</>
            : <>Google stopped accepting Atlas&apos;s access to <b>{connection.googleEmail}</b>. Connect again from a document&apos;s dates.</>
          : "Not connected. To add a document's dates straight to Google Calendar, open its dates and choose Connect Google Calendar."}
      </p>
      {connection && (
        <div>
          <button type="button" className="btn btn-secondary" onClick={() => void disconnect()} disabled={busy}>
            {busy ? "Disconnecting…" : "Disconnect"}
          </button>
        </div>
      )}
      {error && (
        <div className="notice" role="alert">
          <AlertIcon />
          <p>{error}</p>
        </div>
      )}
    </section>
  );
}

// One file with everything Atlas keeps about you (ADR-053). A link can't carry the access
// token, so the file is fetched and handed to the browser, named as the server named it.
function ExportData({ api }: { api: Api }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function download() {
    setBusy(true);
    setError(null);
    try {
      const res = await api.request("/auth/me/export");
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        throw new Error(body?.error?.message ?? "Your data could not be exported.");
      }
      const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "atlas-export.json";
      const url = URL.createObjectURL(await res.blob());
      Object.assign(document.createElement("a"), { href: url, download: name }).click();
      setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } catch (err) {
      setError(err instanceof Error && err.message !== "Failed to fetch" ? err.message : "Could not reach the server.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="ws-section" aria-labelledby="account-export-h">
      <h2 id="account-export-h">Your data</h2>
      <p className="ws-none">
        One file with your account, your organizations and roles, your conversations with the sources each answer cited, your
        ratings, your agent runs and your sign-ins. The documents themselves stay with their organization.
      </p>
      <div>
        <button type="button" className="btn btn-secondary" onClick={() => void download()} disabled={busy}>
          <DownloadIcon />
          {busy ? "Preparing…" : "Download your data"}
        </button>
      </div>
      {error && (
        <div className="notice" role="alert">
          <AlertIcon />
          <p>{error}</p>
        </div>
      )}
    </section>
  );
}

// Closed until asked for. Then the password, or the email typed out for an account that
// only signs in with Google (ADR-051). The server checks it, and that no organization would
// be left without its owner.
function DeleteAccount({ api, me, onDeleted }: Props) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = me.emailSignIn ? value !== "" : value.trim().toLowerCase() === me.email.toLowerCase();

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      const body = me.emailSignIn ? { password: value } : { email: value.trim() };
      await api.json("/auth/me", { method: "DELETE", body: JSON.stringify(body) });
      onDeleted();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not reach the server.");
      setBusy(false);
    }
  }

  return (
    <section className="ws-section danger-zone account-delete" aria-labelledby="account-delete-h">
      <h2 id="account-delete-h">Delete your account</h2>
      <p>
        Deletes your account, and your conversations and agent runs in every organization. Documents and agents you added stay
        with their organization. It can&apos;t be undone. If you own an organization, hand it to someone else or delete it first, on its Team page.
      </p>
      {!open ? (
        <div>
          <button type="button" className="btn btn-secondary btn-danger-quiet" onClick={() => setOpen(true)}>
            Delete account…
          </button>
        </div>
      ) : (
        <form className="ws-add delete-form" onSubmit={submit}>
          <label htmlFor="delete-account-proof">
            {me.emailSignIn ? (
              "Enter your password to confirm"
            ) : (
              <>
                Type <b>{me.email}</b> to confirm
              </>
            )}
          </label>
          <input
            id="delete-account-proof"
            className="field"
            type={me.emailSignIn ? "password" : "text"}
            autoComplete={me.emailSignIn ? "current-password" : "off"}
            spellCheck={false}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            autoFocus
          />
          <div className="delete-actions">
            <button type="submit" className="btn btn-destroy" disabled={!ready || busy}>
              {busy ? "Deleting…" : "Delete my account"}
            </button>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => {
                setOpen(false);
                setValue("");
                setError(null);
              }}
              disabled={busy}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      {error && (
        <div className="notice" role="alert">
          <AlertIcon />
          <p>{error}</p>
        </div>
      )}
    </section>
  );
}
