"use client";

import { useState, type FormEvent } from "react";
import { ApiError } from "@/lib/api";
import type { InvitationPreview } from "@/lib/types";
import { AlertIcon, Logo } from "./Icons";

const failure = (err: unknown) => (err instanceof ApiError ? err.message : "Could not reach the server.");

/* ───────────── A first (or another) organization ───────────── */

interface CreateProps {
  onCreate: (name: string) => Promise<void>;
  // Set when the person already has an organization and can go back to it.
  onCancel?: () => void;
  onSignOut: () => void;
  // Deleting the account, for someone with no organization to reach the menu from.
  onAccount: () => void;
}

export function CreateOrganization({ onCreate, onCancel, onSignOut, onAccount }: CreateProps) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get("name")).trim();
    if (!name) return;
    setBusy(true);
    setError(null);
    try {
      await onCreate(name);
    } catch (err) {
      setError(failure(err));
      setBusy(false);
    }
  }

  return (
    <main className="login">
      <form onSubmit={submit}>
        <div className="heading">
          <Logo size={40} />
          <h1>{onCancel ? "Create another organization" : "Create your organization"}</h1>
          <p>Your team&apos;s documents live in an organization. Once it exists, you can invite people to it.</p>
        </div>
        <label>
          Organization name
          <input className="field" name="name" placeholder="Acme Legal" maxLength={100} autoComplete="organization" required autoFocus />
        </label>
        {error && (
          <div className="notice" role="alert">
            <AlertIcon />
            <p>{error}</p>
          </div>
        )}
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? "Creating…" : "Create organization"}
        </button>
        {onCancel ? (
          <p className="fine">
            <button type="button" className="text-link" onClick={onCancel}>
              Cancel
            </button>
          </p>
        ) : (
          <p className="fine">
            Joining an existing team? Open the invitation link from your email.{" "}
            <button type="button" className="text-link" onClick={onSignOut}>
              Sign out
            </button>{" "}
            or{" "}
            <button type="button" className="text-link" onClick={onAccount}>
              delete your account
            </button>
            .
          </p>
        )}
      </form>
    </main>
  );
}

/* ───────────── An invitation link, opened while signed in ───────────── */

interface AcceptProps {
  preview: InvitationPreview | null;
  invalid: boolean;
  accountEmail: string;
  onAccept: () => Promise<void>;
  onDismiss: () => void;
  onSwitchAccount: () => void;
}

export function AcceptInvitation({ preview, invalid, accountEmail, onAccept, onDismiss, onSwitchAccount }: AcceptProps) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function accept() {
    setBusy(true);
    setError(null);
    try {
      await onAccept();
    } catch (err) {
      setError(failure(err));
      setBusy(false);
    }
  }

  if (invalid || !preview) {
    return (
      <main className="login">
        <div className="panel">
          <div className="heading">
            <Logo size={40} />
            <h1>This invitation link no longer works</h1>
            <p>It was used, withdrawn, or is more than 7 days old. Ask whoever invited you to send a new one.</p>
          </div>
          <button type="button" className="btn btn-primary" onClick={onDismiss}>
            Continue to Atlas
          </button>
        </div>
      </main>
    );
  }

  // Only the invited address can accept (the API checks too): say so before they try.
  const otherAccount = preview.email.toLowerCase() !== accountEmail.toLowerCase();

  return (
    <main className="login">
      <div className="panel">
        <div className="heading">
          <Logo size={40} />
          <h1>Join {preview.organizationName}</h1>
          <p>
            {preview.inviterName} invited you as {preview.role}.
          </p>
        </div>
        {otherAccount ? (
          <>
            <p className="aside">
              This invitation is for <b>{preview.email}</b>, and you&apos;re signed in as <b>{accountEmail}</b>. Sign in with the
              invited address to accept it.
            </p>
            <button type="button" className="btn btn-primary" onClick={onSwitchAccount}>
              Switch account
            </button>
          </>
        ) : (
          <>
            {error && (
              <div className="notice" role="alert">
                <AlertIcon />
                <p>{error}</p>
              </div>
            )}
            <button type="button" className="btn btn-primary" onClick={() => void accept()} disabled={busy}>
              {busy ? "Joining…" : `Join ${preview.organizationName}`}
            </button>
          </>
        )}
        <p className="fine">
          <button type="button" className="text-link" onClick={onDismiss}>
            Not now
          </button>
        </p>
      </div>
    </main>
  );
}

/* ───────────── Links from emails: a new password, or a link that no longer works ───────────── */

const PASSWORD_MIN = 12;

export function ResetPassword({ onReset, onNewLink }: { onReset: (password: string) => Promise<void>; onNewLink: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onReset(String(new FormData(event.currentTarget).get("password")));
    } catch (err) {
      if (err instanceof ApiError && err.code === "LINK_INVALID") setExpired(true);
      else setError(failure(err));
      setBusy(false);
    }
  }

  if (expired) {
    return (
      <LinkProblem
        title="This reset link no longer works"
        text="Reset links work once, for 30 minutes, and only the newest one works. Ask for another."
        action="Send a new link"
        onAction={onNewLink}
      />
    );
  }

  return (
    <main className="login">
      <form onSubmit={submit}>
        <div className="heading">
          <Logo size={40} />
          <h1>Choose a new password</h1>
          <p>You&apos;ll be signed in here, and signed out everywhere else.</p>
        </div>
        <label>
          New password
          <input
            className="field"
            name="password"
            type="password"
            autoComplete="new-password"
            minLength={PASSWORD_MIN}
            maxLength={128}
            aria-describedby="new-password-hint"
            required
            autoFocus
          />
          <span className="hint" id="new-password-hint">
            At least {PASSWORD_MIN} characters. A short sentence is easy to remember.
          </span>
        </label>
        {error && (
          <div className="notice" role="alert">
            <AlertIcon />
            <p>{error}</p>
          </div>
        )}
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? "Saving…" : "Save and sign in"}
        </button>
      </form>
    </main>
  );
}

export function LinkProblem({ title, text, action, onAction }: { title: string; text: string; action: string; onAction: () => void }) {
  return (
    <main className="login">
      <div className="panel">
        <div className="heading">
          <Logo size={40} />
          <h1>{title}</h1>
          <p>{text}</p>
        </div>
        <button type="button" className="btn btn-primary" onClick={onAction}>
          {action}
        </button>
      </div>
    </main>
  );
}
