import { CALENDAR_SCOPE, CalendarError, type GoogleCalendar, type GoogleEvent } from "../connectors/googleCalendar.js";
import { GoogleAccessRevoked } from "../connectors/googleOAuth.js";

// An in-memory Google Calendar for tests: one account, the calendars Atlas made in it, and
// the OAuth steps. Change `state` between calls to play revoked access or a disabled API.
export function createFakeCalendar() {
  const calendars = new Map<string, { summary: string; timeZone: string; events: Map<string, GoogleEvent & { status: string }> }>();
  const state = { email: "lin@example.com", scopes: ["openid", "email", CALENDAR_SCOPE], revoked: false, apiDisabled: false };
  const revokedTokens: string[] = [];
  const calls: string[] = [];
  let made = 0;

  const open = (token: string, calendarId: string) => {
    if (token !== "access-token") throw new GoogleAccessRevoked("bad token");
    if (state.apiDisabled) throw new CalendarError("calendar_api_disabled", "403 accessNotConfigured");
    const calendar = calendars.get(calendarId);
    if (!calendar) throw new CalendarError("calendar_unavailable", "404");
    return calendar;
  };

  const google: GoogleCalendar = {
    authorizationUrl: (request, redirectUri) => `https://accounts.example/auth?${new URLSearchParams({ state: request.state, redirect_uri: redirectUri })}`,
    async exchange(code) {
      if (code !== "good-code") throw new CalendarError("calendar_unavailable", "bad code");
      return { refreshToken: `refresh-${state.email}`, email: state.email, scopes: state.scopes };
    },
    async accessToken(refreshToken) {
      if (state.revoked || !refreshToken.startsWith("refresh-")) throw new GoogleAccessRevoked("revoked");
      return "access-token";
    },
    async revoke(refreshToken) {
      revokedTokens.push(refreshToken);
    },
    async createCalendar(_token, summary, _description, timeZone) {
      if (state.apiDisabled) throw new CalendarError("calendar_api_disabled", "403 accessNotConfigured");
      const id = `cal${++made}@group.calendar.example`;
      calendars.set(id, { summary, timeZone, events: new Map() });
      calls.push(`create ${summary}`);
      return id;
    },
    async calendarExists(_token, calendarId) {
      return calendars.has(calendarId);
    },
    async eventIds(token, calendarId) {
      return [...open(token, calendarId).events.values()].filter((e) => e.status !== "cancelled").map((e) => e.id);
    },
    async putEvent(token, calendarId, event) {
      open(token, calendarId).events.set(event.id, { ...event, status: "confirmed" });
      calls.push(`put ${event.summary}`);
    },
    async deleteEvent(token, calendarId, eventId) {
      const e = open(token, calendarId).events.get(eventId);
      if (e) e.status = "cancelled"; // Google keeps a deleted event's id
      calls.push(`delete ${eventId}`);
    },
  };
  // What the person sees in a calendar: its events that aren't deleted.
  const visible = (calendarId: string) => [...(calendars.get(calendarId)?.events.values() ?? [])].filter((e) => e.status !== "cancelled");
  return { google, state, calendars, revokedTokens, calls, visible };
}
