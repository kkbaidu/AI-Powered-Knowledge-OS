import { createGoogleOAuth, GoogleAccessRevoked, isApiDisabled, refusalReasons, type GoogleClientOptions, type GoogleOAuth } from "./googleOAuth.js";

// Google Calendar, as dates need it (ADR-058): an OAuth flow that yields a refresh token for
// one Google account, and calls on the calendars Atlas made in it. Production talks to
// Google over HTTPS; tests pass a fake with the same shape (test/calendar.ts).

const API = "https://www.googleapis.com/calendar/v3";

// The narrowest Calendar scope: make secondary calendars, and see, create, change and
// delete events in those calendars only. Atlas can't read or change any other calendar.
export const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.app.created";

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

export interface GoogleCalendar extends GoogleOAuth {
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

// Why a Calendar call failed, from Google's answer. A 403 can mean the Calendar API is turned
// off in the Cloud project that owns the client ID: a setup fault worth naming.
async function calendarFailure(res: Response, what: string): Promise<Error> {
  if (res.status === 401) return new GoogleAccessRevoked(`Calendar answered 401 for ${what}`);
  if (res.status === 403 || res.status === 429) {
    const reasons = await refusalReasons(res);
    if (isApiDisabled(reasons)) {
      return new CalendarError("calendar_api_disabled", `The Google Calendar API is disabled (${what})`);
    }
    if (res.status === 429 || reasons.some((r) => /rateLimit|quotaExceeded/i.test(r))) {
      return new CalendarError("calendar_rate_limited", `Calendar is rate limiting (${what})`);
    }
  }
  return new CalendarError("calendar_unavailable", `Calendar answered ${res.status} for ${what}`);
}

export function createGoogleCalendar(options: GoogleClientOptions): GoogleCalendar {
  const doFetch = options.fetch ?? fetch;
  const call = (url: string, init: RequestInit = {}) => doFetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  const api = (token: string, path: string, init: RequestInit = {}) =>
    call(`${API}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers } });

  return {
    ...createGoogleOAuth(options, { scope: CALENDAR_SCOPE, unavailable: (message) => new CalendarError("calendar_unavailable", message) }),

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
