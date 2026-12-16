"use client";

import { useState, type FormEvent } from "react";
import { ApiError } from "@/lib/api";
import type { InvitationPreview } from "@/lib/types";
import { AlertIcon, Logo } from "./Icons";

const PASSWORD_MIN = 12; // the API's rule

// An invitation link opened while signed out: what it is for, or that it no longer works.
export type LinkInvitation = { preview: InvitationPreview | null; invalid: boolean };

type Mode = "sign-in" | "sign-up" | "forgot";

interface Props {
  onSignIn: (email: string, password: string) => Promise<void>;
  // Resolves to whether a confirmation link was emailed (the account waits for it).
  onSignUp: (name: string, email: string, password: string) => Promise<{ verificationRequired: boolean }>;
  onResend: (email: string) => Promise<void>;
  onForgot: (email: string) => Promise<void>;
  invitation: LinkInvitation | null;
  start?: Mode;
}

function message(err: unknown): string {
  if (!(err instanceof ApiError)) return "Could not reach the server.";
  if (err.code === "VALIDATION_ERROR") return `Check the email address, and use a password of at least ${PASSWORD_MIN} characters.`;
  return err.message; // one answer for a wrong email or password, on purpose (ADR-006)
}

export function AuthForm({ onSignIn, onSignUp, onResend, onForgot, invitation, start }: Props) {
  const preview = invitation?.preview ?? null;
  // Someone invited is most likely new to Atlas.
  const [mode, setMode] = useState<Mode>(start ?? (preview ? "sign-up" : "sign-in"));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // After sign-up, or signing in before confirming: the address the link went to.
  const [waiting, setWaiting] = useState<{ email: string; again: boolean } | null>(null);
  const [resetSentTo, setResetSentTo] = useState<string | null>(null);
  const signUp = mode === "sign-up";

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const email = String(form.get("email")).trim();
    const password = String(form.get("password"));
    setBusy(true);
    setError(null);
    try {
      if (mode === "forgot") {
        await onForgot(email);
        setResetSentTo(email);
      } else if (signUp) {
        const { verificationRequired } = await onSignUp(String(form.get("name")).trim(), email, password);
        if (verificationRequired) setWaiting({ email, again: false });
      } else await onSignIn(email, password);
    } catch (err) {
      if (err instanceof ApiError && err.code === "EMAIL_NOT_VERIFIED") setWaiting({ email, again: true });
      else setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  function go(next: Mode) {
    setMode(next);
    setError(null);
    setWaiting(null);
    setResetSentTo(null);
  }

  if (waiting) return <CheckEmail email={waiting.email} again={waiting.again} onResend={onResend} onBack={() => go("sign-in")} />;

  if (resetSentTo) {
    return (
      <main className="login">
        <div className="panel">
          <div className="heading">
            <Logo size={40} />
            <h1>Check your email</h1>
            <p>
              If <b>{resetSentTo}</b> has an Atlas account, a link to choose a new password is on its way. It works for 30 minutes.
            </p>
          </div>
          <p className="fine">
            <button type="button" className="text-link" onClick={() => go("sign-in")}>
              Back to sign in
            </button>
          </p>
        </div>
      </main>
    );
  }

  if (mode === "forgot") {
    return (
      <main className="login">
        <form onSubmit={submit}>
          <div className="heading">
            <Logo size={40} />
            <h1>Reset your password</h1>
            <p>Enter your account&apos;s email, and we&apos;ll send a link to choose a new password.</p>
          </div>
          <label>
            Email
            <input className="field" name="email" type="email" placeholder="you@company.com" autoComplete="username" required autoFocus />
          </label>
          {error && (
            <div className="notice" role="alert">
              <AlertIcon />
              <p>{error}</p>
            </div>
          )}
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? "Sending…" : "Send reset link"}
          </button>
          <p className="fine">
            <button type="button" className="text-link" onClick={() => go("sign-in")}>
              Back to sign in
            </button>
          </p>
        </form>
      </main>
    );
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
          <span className="label-row">
            Password
            {!signUp && (
              <button type="button" className="text-link quiet" onClick={() => go("forgot")}>
                Forgot password?
              </button>
            )}
          </span>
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
          <button type="button" className="text-link" onClick={() => go(signUp ? "sign-in" : "sign-up")}>
            {signUp ? "Sign in" : "Create an account"}
          </button>
        </p>
      </form>
    </main>
  );
}

// Waiting for the confirmation link: where it went, and a way to send it again.
function CheckEmail({ email, again, onResend, onBack }: { email: string; again: boolean; onResend: (email: string) => Promise<void>; onBack: () => void }) {
  const [state, setState] = useState<"idle" | "sending" | "sent" | "error">("idle");
  async function resend() {
    setState("sending");
    try {
      await onResend(email);
      setState("sent");
    } catch {
      setState("error");
    }
  }
  return (
    <main className="login">
      <div className="panel">
        <div className="heading">
          <Logo size={40} />
          <h1>{again ? "Confirm your email first" : "Check your email"}</h1>
          <p>
            We sent a link to <b>{email}</b>. Open it to {again ? "finish creating your account" : "confirm the address"}, and you&apos;re in.
            It works for 24 hours.
          </p>
        </div>
        {state === "error" && (
          <div className="notice" role="alert">
            <AlertIcon />
            <p>The email could not be sent just now. Wait a few minutes, then try again.</p>
          </div>
        )}
        <button type="button" className="btn btn-secondary" onClick={() => void resend()} disabled={state === "sending" || state === "sent"}>
          {state === "sending" ? "Sending…" : state === "sent" ? "Sent. Check your inbox" : "Send the link again"}
        </button>
        <p className="fine">
          Wrong address, or already confirmed?{" "}
          <button type="button" className="text-link" onClick={onBack}>
            Sign in
          </button>
        </p>
      </div>
    </main>
  );
}
