"use client";

import { useState, type FormEvent } from "react";
import { ApiError } from "@/lib/api";
import type { InvitationPreview } from "@/lib/types";
import { AlertIcon, Logo } from "./Icons";

const PASSWORD_MIN = 12; // the API's rule

// An invitation link opened while signed out: what it is for, or that it no longer works.
export type LinkInvitation = { preview: InvitationPreview | null; invalid: boolean };

interface Props {
  onSignIn: (email: string, password: string) => Promise<void>;
  onSignUp: (name: string, email: string, password: string) => Promise<void>;
  invitation: LinkInvitation | null;
}

function message(err: unknown): string {
  if (!(err instanceof ApiError)) return "Could not reach the server.";
  if (err.code === "VALIDATION_ERROR") return `Check the email address, and use a password of at least ${PASSWORD_MIN} characters.`;
  return err.message; // one answer for a wrong email or password, on purpose (ADR-006)
}

export function AuthForm({ onSignIn, onSignUp, invitation }: Props) {
  const preview = invitation?.preview ?? null;
  // Someone invited is most likely new to Atlas.
  const [mode, setMode] = useState<"sign-in" | "sign-up">(preview ? "sign-up" : "sign-in");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const signUp = mode === "sign-up";

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const email = String(form.get("email"));
    const password = String(form.get("password"));
    setBusy(true);
    setError(null);
    try {
      if (signUp) await onSignUp(String(form.get("name")).trim(), email, password);
      else await onSignIn(email, password);
    } catch (err) {
      setError(message(err));
      setBusy(false);
    }
  }

  function switchMode() {
    setMode(signUp ? "sign-in" : "sign-up");
    setError(null);
  }

  const title = preview ? `Join ${preview.organizationName}` : signUp ? "Create your Atlas account" : "Sign in to Atlas";
  const lead = preview
    ? `${preview.inviterName} invited you as ${preview.role}. ${signUp ? "Create an account" : "Sign in"} with ${preview.email} to accept.`
    : signUp
      ? "Then start an organization, or join the one that invited you."
      : "Answers from your organization's documents, with sources.";

  return (
    <main className="login">
      {/* key: a fresh form per mode, so the browser offers the right saved password. */}
      <form key={mode} onSubmit={submit}>
        <div className="heading">
          <Logo size={40} />
          <h1>{title}</h1>
          <p>{lead}</p>
        </div>
        {invitation?.invalid && (
          <div className="notice" role="status">
            <AlertIcon />
            <p>This invitation link no longer works: it was used, withdrawn, or is more than 7 days old. Ask whoever invited you for a new one.</p>
          </div>
        )}
        {signUp && (
          <label>
            Your name
            <input className="field" name="name" autoComplete="name" maxLength={100} required autoFocus />
          </label>
        )}
        <label>
          Email
          <input
            className="field"
            name="email"
            type="email"
            placeholder="you@company.com"
            autoComplete={signUp ? "email" : "username"}
            defaultValue={preview?.email}
            required
            autoFocus={!signUp && !preview}
          />
        </label>
        <label>
          Password
          <input
            className="field"
            name="password"
            type="password"
            autoComplete={signUp ? "new-password" : "current-password"}
            minLength={signUp ? PASSWORD_MIN : undefined}
            maxLength={128}
            aria-describedby={signUp ? "password-hint" : undefined}
            required
            autoFocus={!signUp && !!preview}
          />
          {signUp && (
            <span className="hint" id="password-hint">
              At least {PASSWORD_MIN} characters. A short sentence is easy to remember.
            </span>
          )}
        </label>
        {error && (
          <div className="notice" role="alert">
            <AlertIcon />
            <p>{error}</p>
          </div>
        )}
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {signUp ? (busy ? "Creating account…" : preview ? "Create account and join" : "Create account") : busy ? "Signing in…" : preview ? "Sign in and join" : "Sign in"}
        </button>
        <p className="fine">
          {signUp ? "Already have an account?" : "New to Atlas?"}{" "}
          <button type="button" className="text-link" onClick={switchMode}>
            {signUp ? "Sign in" : "Create an account"}
          </button>
        </p>
      </form>
    </main>
  );
}
