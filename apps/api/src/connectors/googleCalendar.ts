import { codeChallenge, type AuthorizationRequest } from "../auth/google.js";

// Google Calendar, as dates need it (ADR-058): an OAuth flow that yields a refresh token for
// one Google account, and calls on the calendars Atlas made in it. Production talks to
// Google over HTTPS; tests pass a fake with the same shape (test/calendar.ts).

const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const API = "https://www.googleapis.com/calendar/v3";

// The narrowest Calendar scope: make secondary calendars, and see, create, change and
// delete events in those calendars only. Atlas can't read or change any other calendar.
export const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.app.created";

// Google no longer accepts the refresh token: revoked, expired, or the password changed.
export class CalendarAccessRevoked extends Error {
  override name = "CalendarAccessRevoked";
}

// A call failed for a reason worth naming. `code` is stored or shown, never Google's message.
export class CalendarError extends Error {
  override name = "CalendarError";
  constructor(
    readonly code: "calendar_api_disabled" | "calendar_unavailable" | "calendar_rate_limited",
    message: string,
  ) {
    super(message);
  }
}

// One event as Google takes it. `id` is Atlas's: the same event is the same Google event,
// so sending again updates it rather than adding a copy.
export interface GoogleEvent {
  id: string;
  summary: string;
  location?: string;
  description: string;
  start: { date: string } | { dateTime: string; timeZone: string };
  end: { date: string } | { dateTime: string; timeZone: string };
  recurrence?: string[];
}

export interface GoogleCalendar {
  authorizationUrl(request: AuthorizationRequest, redirectUri: string): string;
  // `scopes` is what the person actually granted: Google lets them untick it.
  exchange(code: string, request: AuthorizationRequest, redirectUri: string): Promise<{ refreshToken: string; email: string; scopes: string[] }>;
  accessToken(refreshToken: string): Promise<string>;
  revoke(refreshToken: string): Promise<void>;
  // Makes a calendar; returns its id.
  createCalendar(token: string, summary: string, description: string, timeZone: string): Promise<string>;
  // False when it was deleted in Google, or isn't one this account can reach.
  calendarExists(token: string, calendarId: string): Promise<boolean>;
  // The ids of the events in it now (not those already deleted).
  eventIds(token: string, calendarId: string): Promise<string[]>;
  // Creates the event, or replaces it, restoring it if it was deleted.
  putEvent(token: string, calendarId: string, event: GoogleEvent): Promise<void>;
  deleteEvent(token: string, calendarId: string, eventId: string): Promise<void>;
}

interface Options {
  clientId: string;
  clientSecret: string;
  fetch?: typeof fetch;
}

// Why a Calendar call failed, from Google's answer. A 403 can mean the Calendar API is turned
// off in the Cloud project that owns the client ID: a setup fault worth naming.
async function calendarFailure(res: Response, what: string): Promise<Error> {
  if (res.status === 401) return new CalendarAccessRevoked(`Calendar answered 401 for ${what}`);
  if (res.status === 403 || res.status === 429) {
    const body = (await res.json().catch(() => null)) as { error?: { errors?: { reason?: string }[]; details?: { reason?: string }[] } } | null;
    const reasons = [...(body?.error?.errors ?? []), ...(body?.error?.details ?? [])].map((e) => e.reason);
    if (reasons.includes("accessNotConfigured") || reasons.includes("SERVICE_DISABLED")) {
      return new CalendarError("calendar_api_disabled", `The Google Calendar API is disabled (${what})`);
    }
    if (res.status === 429 || reasons.some((r) => r && /rateLimit|quotaExceeded/i.test(r))) {
      return new CalendarError("calendar_rate_limited", `Calendar is rate limiting (${what})`);
    }
  }
  return new CalendarError("calendar_unavailable", `Calendar answered ${res.status} for ${what}`);
}

export function createGoogleCalendar({ clientId, clientSecret, fetch: doFetch = fetch }: Options): GoogleCalendar {
  const call = (url: string, init: RequestInit = {}) => doFetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  const api = (token: string, path: string, init: RequestInit = {}) =>
    call(`${API}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers } });

  async function tokens(body: Record<string, string>) {
    const res = await call(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...body, client_id: clientId, client_secret: clientSecret }),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (json.error === "invalid_grant") throw new CalendarAccessRevoked("Google refused the refresh token");
    if (!res.ok) throw new CalendarError("calendar_unavailable", `Google token endpoint answered ${res.status}`);
    return json;
  }

  return {
    authorizationUrl(request, redirectUri) {
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: `openid email ${CALENDAR_SCOPE}`,
        state: request.state,
        code_challenge: codeChallenge(request.codeVerifier),
        code_challenge_method: "S256",
        // offline + consent: Google sends a refresh token only on a fresh consent.
        access_type: "offline",
        prompt: "consent select_account",
        include_granted_scopes: "false",
      });
      return `${AUTHORIZE_URL}?${params}`;
    },

    async exchange(code, request, redirectUri) {
      const json = await tokens({ grant_type: "authorization_code", code, code_verifier: request.codeVerifier, redirect_uri: redirectUri }).catch(
        (err: unknown) => {
          throw err instanceof CalendarAccessRevoked ? new CalendarError("calendar_unavailable", "Google refused the code") : err;
        },
      );
      const { refresh_token: refreshToken, id_token: idToken, scope } = json;
      if (typeof refreshToken !== "string" || typeof idToken !== "string") {
        throw new CalendarError("calendar_unavailable", "Google sent no refresh token or ID token");
      }
      // Straight from Google's token endpoint over TLS, and used only to show which account
      // is connected, so its claims are read without checking the signature (as for Drive).
      const claims = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as { email?: unknown };
      return {
        refreshToken,
        email: typeof claims.email === "string" ? claims.email.toLowerCase() : "unknown",
        scopes: typeof scope === "string" ? scope.split(" ") : [],
      };
    },

    async accessToken(refreshToken) {
      const json = await tokens({ grant_type: "refresh_token", refresh_token: refreshToken });
      if (typeof json.access_token !== "string") throw new CalendarError("calendar_unavailable", "Google sent no access token");
      return json.access_token;
    },

    async revoke(refreshToken) {
      await call(REVOKE_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: refreshToken }) });
    },

    async createCalendar(token, summary, description, timeZone) {
      const res = await api(token, "/calendars", { method: "POST", body: JSON.stringify({ summary, description, timeZone }) });
      if (!res.ok) throw await calendarFailure(res, "creating a calendar");
      return ((await res.json()) as { id: string }).id;
    },

    async calendarExists(token, calendarId) {
      const res = await api(token, `/calendars/${encodeURIComponent(calendarId)}`);
      if (res.status === 404 || res.status === 403) return false; // deleted, or another account's
      if (!res.ok) throw await calendarFailure(res, "a calendar");
      return true;
    },

    async eventIds(token, calendarId) {
      const ids: string[] = [];
      let pageToken: string | undefined;
      do {
        const params = new URLSearchParams({ maxResults: "2500", fields: "nextPageToken,items(id)", ...(pageToken ? { pageToken } : {}) });
        const res = await api(token, `/calendars/${encodeURIComponent(calendarId)}/events?${params}`);
        if (!res.ok) throw await calendarFailure(res, "listing events");
        const page = (await res.json()) as { nextPageToken?: string; items?: { id: string }[] };
        ids.push(...(page.items ?? []).map((e) => e.id));
        pageToken = page.nextPageToken;
      } while (pageToken);
      return ids;
    },

    async putEvent(token, calendarId, event) {
      const path = `/calendars/${encodeURIComponent(calendarId)}/events`;
      // Replace first: it also brings back an event deleted earlier, whose id Google keeps
      // (inserting that id again would be refused as a duplicate).
      const body = JSON.stringify({ ...event, status: "confirmed" });
      const updated = await api(token, `${path}/${encodeURIComponent(event.id)}`, { method: "PUT", body });
      if (updated.ok) return;
      if (updated.status !== 404) throw await calendarFailure(updated, "updating an event");
      const inserted = await api(token, path, { method: "POST", body });
      if (!inserted.ok) throw await calendarFailure(inserted, "adding an event");
    },

    async deleteEvent(token, calendarId, eventId) {
      const res = await api(token, `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, { method: "DELETE" });
      if (!res.ok && res.status !== 404 && res.status !== 410) throw await calendarFailure(res, "deleting an event");
    },
  };
}
