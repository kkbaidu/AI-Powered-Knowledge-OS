# ADR-050: A privacy notice and terms, written from the system

Status: Accepted · Date: 2026-12-17

## Context
Pilot teams will upload contracts and policies. Before they do, they'll ask where the data lives, who can see it, what goes to Gemini, and how to delete it. The launch checklist needed a privacy notice and terms of use, linked from sign-up.

Notices are often copied from a template, and then describe a system nobody built. The risk with Atlas runs the other way. Its answers are only worth trusting if they're grounded in sources, and the same should go for what it says about itself.

## Decision
- **Every statement is something the code or infrastructure does,** checked before it was written:
  - the region (`infra/bin/atlas.ts`: eu-north-1);
  - backups (7 days for the database, 30 days for file versions, ADR-033);
  - log retention (30 days);
  - cookies (the refresh cookie, plus two short-lived ones for Google);
  - the email outbox clearing bodies once sent (ADR-036);
  - the audit log's contents (ADR-025);
  - organization deletion (ADR-049).
  A comment on each page says the same: change the system, change the page.
- **Writing it found two things the system didn't do,** and they were fixed or reworded rather than promised:
  - *Expired sessions were never deleted.* The table even had an index labelled "cleanup job", but no job. Each session keeps a device string and an IP address, so the worker's sweep now deletes sessions past their expiry. A refresh moves the expiry 30 days on, so a session goes 30 days after its last use.
  - *"You can see and end your sessions"* wasn't true: the web app has no session list. The notice says what is true, that a password reset ends every other session.
- **What can't be checked in code is stated and flagged.**
  - *Gemini's data use* depends on the plan. On the paid tier, Google doesn't use the content to improve its products; on the free tier it may. The notice assumes paid, and the launch checklist asks the owner to confirm it.
  - *Account deletion* had no button yet, so the notice said it was done by hand on request. It's now self-service (ADR-051).
- **The operator's name and contact live in one file** (`apps/web/src/lib/legal.ts`). While they're empty, both pages show a draft banner. An unfinished notice can't pass for a final one, and filling two strings removes the banner.
- **Plain pages at `/privacy` and `/terms`,** static, readable without signing in, and in the app's own type and colours. Sign-up says "By creating an account, you agree to the terms of use and acknowledge the privacy notice". Sign-in says the same with "By continuing", because signing in with Google can also create an account.
- **The terms are short and pilot-shaped:**
  - first release, no uptime guarantee;
  - your content stays yours;
  - answers can be wrong, so check the source;
  - fair use, ending, liability.
  They're a draft for a legal review, not a substitute for one.

## Results
- A new integration test: expired sessions, revoked or not, are deleted; live ones stay.
- Totals: API 330 unit and 367 integration tests, web 74. Lint is clean, and the build prerenders both pages as static.
- Checked in the browser: both pages, the draft banner, and the links at sign-up.

## Known limitations
- **Not legal advice.** The structure follows what a GDPR notice needs (who, what, why, where, who else, how long, rights), but a lawyer should review both pages before paying customers.
- **No acceptance record.** Sign-up doesn't store which version of the terms was accepted. That's fine for pilots; it's needed once the terms change.
- ~~**No data export.**~~ Self-service since ADR-053, as account deletion is since ADR-051.
- **Changes are promised by email to owners,** with no mechanism yet. For a handful of pilots, that's a manual email.

## Interview notes
- *Why write it from the code instead of a template?* A template describes some other product. Writing each claim against the system turned up two that would have been false: an expired-session cleanup that didn't exist, and a session list the app doesn't have. One was fixed, the other reworded. A notice that's wrong is worse than none, because it's a promise.
- *Why a draft banner instead of placeholder text?* Placeholders like "[Company]" get shipped. A banner that only goes away when the real values are set makes the unfinished state visible to the reader, not just the developer.
- *Why name Gemini, and say it may process data outside the EU?* It's what a careful buyer asks first, and the honest answer is a selling point when it's stated plainly: paid tier, not used for training, the database and files in Stockholm.
