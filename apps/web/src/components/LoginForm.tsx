"use client";

import { useState, type FormEvent } from "react";
import { ApiError } from "@/lib/api";
import { AlertIcon, Logo } from "./Icons";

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
          <Logo size={40} />
          <h1>Sign in to Atlas</h1>
          <p>Answers from your organization&apos;s documents, with sources.</p>
        </div>
        <label>
          Email
          <input className="field" name="email" type="email" placeholder="you@company.com" autoComplete="username" required />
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
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
      </form>
    </main>
  );
}
