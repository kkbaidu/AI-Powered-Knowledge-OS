import type { CookieOptions, Request, Response } from "express";
import type { Config } from "../config.js";

export const REFRESH_COOKIE_NAME = "refresh_token";
// The browser sends the cookie only to the auth endpoints, never with /documents
// or any other request, which shrinks both exposure and CSRF surface.
export const REFRESH_COOKIE_PATH = "/api/v1/auth";

type CookieSettings = Pick<Config["auth"], "refreshTokenTtlSeconds" | "secureCookies">;

// - httpOnly: JavaScript cannot read it, so an XSS bug cannot steal it.
// - secure:   HTTPS only (production).
// - sameSite strict: never sent on cross-site requests, which is the CSRF defence for
//   /auth/refresh. Revisit (and add a CSRF token) if the web app is ever served from a
//   different registrable domain than the API.
// - path:     limited to the auth endpoints.
function baseOptions(settings: Pick<CookieSettings, "secureCookies">): CookieOptions {
  return {
    httpOnly: true,
    secure: settings.secureCookies,
    sameSite: "strict",
    path: REFRESH_COOKIE_PATH,
  };
}

export function setRefreshCookie(res: Response, token: string, settings: CookieSettings): void {
  res.cookie(REFRESH_COOKIE_NAME, token, {
    ...baseOptions(settings),
    maxAge: settings.refreshTokenTtlSeconds * 1000, // Express takes milliseconds
  });
}

// Clearing must repeat the same path/flags, or the browser treats it as a different cookie.
export function clearRefreshCookie(
  res: Response,
  settings: Pick<CookieSettings, "secureCookies">,
): void {
  res.clearCookie(REFRESH_COOKIE_NAME, baseOptions(settings));
}

// Express 5 sets cookies but does not parse them. One cookie is all we read, so a tiny
// parser is cheaper than a dependency. Returns undefined if absent or unreadable.
export function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;

  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw) || undefined;
    } catch {
      return undefined; // malformed %-escape: treat as missing, never throw
    }
  }
  return undefined;
}

// Sign in with Google (ADR-039): the attempt's state, nonce and PKCE verifier, between
// leaving for Google and coming back. SameSite=Lax, not Strict: the browser must send it
// on the redirect back from accounts.google.com, a navigation another site started. It
// lives 10 minutes, only on the Google routes, and is cleared when used.
export const OAUTH_COOKIE_NAME = "oauth_google";
const OAUTH_COOKIE_PATH = "/api/v1/auth/google";

function oauthOptions(settings: Pick<CookieSettings, "secureCookies">): CookieOptions {
  return { httpOnly: true, secure: settings.secureCookies, sameSite: "lax", path: OAUTH_COOKIE_PATH };
}

export function setOAuthCookie(res: Response, value: string, settings: Pick<CookieSettings, "secureCookies">): void {
  res.cookie(OAUTH_COOKIE_NAME, value, { ...oauthOptions(settings), maxAge: 10 * 60 * 1000 });
}

export function clearOAuthCookie(res: Response, settings: Pick<CookieSettings, "secureCookies">): void {
  res.clearCookie(OAUTH_COOKIE_NAME, oauthOptions(settings));
}
