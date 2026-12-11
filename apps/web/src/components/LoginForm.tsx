"use client";

import { useState, type FormEvent } from "react";
import { ApiError } from "@/lib/api";
import { AlertIcon } from "./Icons";

export function LoginForm({ onLogin }: { onLogin: (email: string, password: string) => Promise<void> }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    try {
      await onLogin(String(form.get("email")), String(form.get("password")));
    } catch (err) {
      // The API gives one answer for a wrong email or password, on purpose (ADR-006).
      setError(err instanceof ApiError ? err.message : "Could not reach the server.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="login">
      <form onSubmit={submit}>
        <div className="heading">
          <span className="mark" aria-hidden="true">A</span>
          <h1>Sign in to Atlas</h1>
          <p className="muted">Ask questions about your documents.</p>
        </div>
        <label>
          Email
          <input className="field" name="email" type="email" autoComplete="username" required />
        </label>
        <label>
          Password
          <input className="field" name="password" type="password" autoComplete="current-password" required />
        </label>
        {error && (
          <div className="notice" role="alert">
            <AlertIcon />
            <p>{error}</p>
          </div>
        )}
        <button type="submit" className="btn-primary" disabled={busy}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
      </form>
    </main>
  );
}
