# ADR-058: Dates into Google Calendar

Status: Accepted · Date: 2026-12-18

## Context
ADR-057 reads a document's dates into events a person reviews, and exports the approved ones as a calendar file. A file works everywhere, but it's a one-off. Import it twice and every event is doubled. Fix a time in Atlas and the calendar doesn't change. For a timetable that gets corrected during a term, that's the wrong shape. The person wants their calendar to *follow* what they approved.

Google Calendar is the calendar most of Atlas's users have, and Atlas already has a Google OAuth client and a connector key (ADR-043).

## Decision
- **The narrowest scope Google offers: `calendar.app.created`.**
  - Atlas may make secondary calendars, and see, create, change and delete events in those calendars only.
  - It can't read the person's other calendars or events, and it can't add to their main calendar.
  - Broader options were rejected:
    - `calendar.events.owned` writes to any calendar the person owns;
    - `calendar.events` and `calendar` read everything.
  - Atlas has no reason to see someone's schedule, so it shouldn't be able to.
- **One calendar per document**, named after it ("Sem2 timetable (Atlas)").
  - A timetable is a unit people want to show, hide, share or delete as one, and Google already gives them those controls for a calendar.
  - It also makes "Atlas's events" a well-defined set, which the next decision depends on.
- **Sending makes the calendar match the approved events.**
  - Each event's Google id is its Atlas id without dashes, which is valid base32hex.
  - Atlas replaces each approved event (PUT), falling back to inserting it, and deletes events whose ids are its own but are no longer approved.
  - So pressing again changes nothing, an edit updates the event in place, and an unticked event disappears.
  - PUT comes first because Google keeps a deleted event's id: inserting it again is refused, while replacing it brings it back.
  - Events the person adds to that calendar themselves don't have Atlas-shaped ids, and are never touched.
- **The connection belongs to the person, not the organization.**
  - It's one row per user, `calendar_connections`, deleted with the account.
  - The refresh token is sealed with the connector key, as Drive's is, and never stored or logged in clear.
  - Connecting starts beside the dates being added, and Google sends the person back to them.
  - The account page shows the connection and disconnects it. Disconnecting deletes the row and revokes the token at Google; the calendars stay, because they're the person's data.
- **The same safety as Drive's connect flow:**
  - PKCE;
  - a sealed, HttpOnly, Lax, ten-minute attempt cookie scoped to the callback;
  - the state checked against it;
  - the granted scopes checked, with the grant revoked if Calendar was unticked;
  - a token from a previous Google account revoked on reconnecting.
- **Failure is explicit.**
  - **Revoked access:** `invalid_grant` or a 401 marks the connection `needs_reconnect`, and the page offers to connect again.
  - **Turned-off API:** a 403 `accessNotConfigured`/`SERVICE_DISABLED` gets its own message, aimed at whoever runs Atlas.
  - **Rate limits:** these say "try again in a minute".
  - **A deleted calendar:** if the calendar was deleted in Google, or the person reconnected with another account, the next send makes a new calendar.
  - **Concurrent sends:** one send per reading at a time, with a 5-minute lease. A second press is refused rather than doubling the work.
- **One plan, two outputs.**
  - The file and Google get their dates from the same function (`planEvents`): first weekday of the term, a one-hour default, an exclusive all-day end, and `UNTIL` in UTC at the end of the term's last day.
  - They can't disagree.
- **Limits:**
  - 300 events per send, past which the file is the way;
  - 20 sends per 10 minutes per person;
  - 4 calls to Google at a time.

## Results
- **End to end against real Google**, with the messy timetable image from ADR-057 read by the real Gemini model (10 events) and a test user's Google account:
  - **Connecting:** consent showed only the app-created-calendars permission, and the person landed back on the same dates.
  - **The first send:** created "Sem2 timetable (Atlas)" with 10 events. Read back from Google:
    - 7 weekly classes, starting on their first day of term and repeating until 2 April;
    - an all-day deadline;
    - a one-hour midterm in the Great Hall;
    - all-day exams from 3 to 21 May.
  - **Sending again:** 10 sent, 0 removed, still one calendar.
  - **Unticking the midterm:** removed it from Google. Ticking it again brought it back under the same id.
  - **Disconnecting:** a script holding the old token tried it afterwards, and Google refused it.
- **What the live test caught that the fakes didn't:**
  - **Times with seconds.** The database returns times as `09:00:00`, which would have become `09:00:00:00` in Google's request. The integration test caught it first, and it's covered by a unit test now.
  - **Setup failures read clearly.**
    - The first attempt failed with `redirect_uri_mismatch` until the callback address was registered on the OAuth client.
    - The next failed because the Calendar API wasn't enabled in the client's project.
    - Atlas said exactly that, left nothing half-made, and worked as soon as it was turned on.

  These are the steps the deployment checklist needs.
- **Unit tests:**
  - the Google event shape:
    - weekly, timed, all-day and multi-day events;
    - an end time rolling past midnight;
    - times with seconds;
    - valid ids;
  - reading where to return to after Google, and the error texts.
- **Integration tests:**
  - connecting and returning;
  - the sealed token;
  - a forged or missing attempt;
  - Calendar unticked;
  - disconnecting revokes;
  - sending before connecting;
  - creating and keeping a calendar in step, leaving the person's own events alone, and restoring an unticked event;
  - a calendar deleted in Google;
  - revoked access;
  - a turned-off API, then recovery;
  - a send already running;
  - the export listing the connection.
- **Totals:** API 379 unit and 409 integration tests, web 85. Lint and typecheck are clean.

## Known limitations
- **Google's verification.** Whether `calendar.app.created` is "sensitive" is shown on the Cloud console's Data Access page, not in Google's docs. Until the app is verified, only test users can connect.
- **Sending is synchronous.** A few hundred events take tens of seconds while the person waits. It's fine for timetables. A send cut off midway leaves part of the change made; the next send finishes it, because each send converges.
- **Deleting an account doesn't revoke the Calendar token at Google.** The row and the sealed token are deleted with the account, so Atlas can't use it, but the grant stays listed in the person's Google account until they remove it.
- **Google sync is one way.** Edits made in Google to Atlas's events are overwritten by the next send, and aren't read back.
- **Drive and Calendar each have their own OAuth code** (`googleDrive.ts`, `googleCalendar.ts`). They're near-duplicates; a shared Google OAuth helper is a worthwhile clean-up.

## Interview notes
- *Why not just write to the person's main calendar?* That needs a scope that can change any event they own, for a feature that only ever adds a timetable. With `calendar.app.created`, a bug in Atlas can at worst damage Atlas's own calendars. Least privilege isn't only about what Atlas does today. It limits what a bug, a stolen token or a future feature could do.
- *How do you avoid duplicates without storing Google's ids?* Atlas chooses the ids. Google lets the client set an event id, so each approved event always maps to the same Google event, and the calendar is made to match a set. Sending becomes idempotent, which also makes retries after a partial failure safe.
- *Why PUT before POST?* Google keeps a deleted event's id, so re-inserting it fails as a duplicate. Replacing it works, and brings it back. The integration fake models this, and the live test confirmed it.
- *What did the live test catch?* Two setup mistakes that only exist against the real service: a redirect URI and a disabled API. Both were reported precisely. Plus a format bug that the integration test caught first, because it read events back from the database the way production does.
