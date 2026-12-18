import type { CookieOptions, Request, Response } from "express";
import { newAuthorizationRequest, type AuthorizationRequest } from "../auth/google.js";
import { readCookie } from "../auth/cookies.js";
import { revokeIfUnused } from "../connectors/googleGrants.js";
import type { GoogleGrant, GoogleOAuth } from "../connectors/googleOAuth.js";
import type { Database } from "../db/client.js";
import type { SecretBox } from "../infra/secretBox.js";

// The trip to Google's consent screen and back, for connecting Drive or Calendar (ADR-066).
// The checks that make it safe are here; what to save, and where, is each connector's.

interface Options {
  db: Database;
  name: string; // for the log
  callbackPath: string;
  cookie: string;
  context: string; // seals the cookie for this connector only
  scope: string; // without it the connection is no use
  notGranted: string; // the error to show then
  appUrl: string;
  secureCookies: boolean;
}

interface Connector {
  google: GoogleOAuth;
  secrets: SecretBox;
}

// `attempt` is who started it, and for what. It's there with an error too when it could be
// read, so the page can return to where the person was.
type Returned<T> =
  | { error: string; attempt: (T & AuthorizationRequest) | null }
  // `discard` gives the grant back to Google: for a caller that finds it can't save it.
  | { error?: undefined; attempt: T & AuthorizationRequest; granted: GoogleGrant; discard: () => Promise<void> };

export function googleConnect<T extends { userId: string }>(options: Options) {
  const { db, name, callbackPath, cookie, context, scope, notGranted, appUrl, secureCookies } = options;
  const redirectUri = `${appUrl}${callbackPath}`;
  // Like the sign-in cookie: Lax, so it comes back on Google's redirect; 10 minutes; only
  // on the callback. Sealed, so the browser can neither read nor change what it carries.
  const attributes: CookieOptions = { httpOnly: true, secure: secureCookies, sameSite: "lax", path: callbackPath };

  return {
    // Remembers the attempt in this browser; returns Google's address to send it to.
    start(res: Response, { google, secrets }: Connector, about: T): string {
      const attempt = { ...newAuthorizationRequest(), ...about };
      res.cookie(cookie, secrets.seal(JSON.stringify(attempt), context), { ...attributes, maxAge: 10 * 60 * 1000 });
      return google.authorizationUrl(attempt, redirectUri);
    },

    async finish(req: Request, res: Response, connector: Connector | undefined): Promise<Returned<T>> {
      const sealed = readCookie(req, cookie);
      res.clearCookie(cookie, attributes); // one use, whatever happens next
      if (!connector) return { error: "unavailable", attempt: null };
      const { google, secrets } = connector;
      const opened = sealed ? secrets.open(sealed, context) : null;
      const attempt = opened ? (JSON.parse(opened) as T & AuthorizationRequest) : null;
      if (req.query.error === "access_denied") return { error: "cancelled", attempt };

      // The state must match this browser's attempt. Otherwise someone could finish their own
      // connection in your browser: their files in your workspace, or your dates in their
      // calendar.
      const { code, state } = req.query;
      if (!attempt || typeof code !== "string" || typeof state !== "string" || state !== attempt.state) {
        req.log.warn({ hasAttempt: Boolean(attempt) }, `${name} connect: state missing or mismatched`);
        return { error: "failed", attempt };
      }

      let granted: GoogleGrant;
      try {
        granted = await google.exchange(code, attempt, redirectUri);
      } catch (err) {
        req.log.error({ err }, `${name} connect: code exchange failed`);
        return { error: "failed", attempt };
      }
      const discard = () => revokeIfUnused(db, google, granted.email, granted.refreshToken);
      if (!granted.scopes.includes(scope)) {
        await discard();
        return { error: notGranted, attempt };
      }
      return { attempt, granted, discard };
    },
  };
}
