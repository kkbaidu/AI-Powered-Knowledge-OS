# ADR-025: Audit log

Status: Accepted · Date: 2026-12-14

## Context
Logs say what the system did; they rotate, they are noisy, and anyone who can delete a log
line can hide a change. An organization's admins need a different record: who changed
what in their organization, kept for good, that they can read themselves and trust. Atlas
changes roles, removes members, deletes documents and lets agents save into workspaces, so
"who did that?" has to have an answer.

## What it does
- **Records** 24 kinds of change: sign-ins and failed sign-ins, organization changes,
  invitations, role changes and removals, workspaces and their members, uploads and
  deletions, agents, their triggers, and every approval or refusal of an agent's action.
- **Each event** holds who did it, what it was about, what changed (from and to), the
  client's IP and the request id.
- **`GET /organizations/:id/audit`** lists events newest first, a page at a time, filtered by
  action or group ("member."). Needs the new `audit.read` permission (Owner and Admin).
- **`GET /organizations/:id/audit/verify`** recomputes the organization's hash chain.
- **In the web app**, an Audit view for those roles: one sentence per event, grouped by
  day, filters in the rail, and a Verify button.

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| Written in the same transaction as the change | A change and its record are saved together or not at all: no change without an entry, no entry for a change that failed (tested) | Changes that were one statement are now a short transaction |
| In Postgres, not a log pipeline | Already transactional with the data; queryable per organization; nothing new to run | At large volume, stream it out (CDC) to cheaper storage |
| Append-only, enforced by a trigger | The app's own code cannot change or remove an event, even by mistake: UPDATE, DELETE and TRUNCATE all fail with `42501` (tested) | The database owner can drop the trigger, which is why there is also a chain |
| A hash chain per organization | Each event stores SHA-256 over its fields and the previous event's hash. Editing an event, removing one from the middle or relinking shows up when the chain is recomputed (tested by switching the trigger off inside a rolled-back transaction) | Cannot detect events removed from the end: that needs the latest hash kept elsewhere (an anchor) |
| One writer per chain at a time (`pg_advisory_xact_lock`) | Two concurrent changes must not claim the same place in the chain. The lock is per organization and held only until commit (20 concurrent writes: sequence 1..21, chain valid) | Audited writes in one organization queue behind each other; fine at human speed |
| Account events chain per person, not one shared chain | One shared "account" chain would make every sign-in in the system wait for one lock | A person's sign-ins are not visible to org admins (they belong to no organization) |
| Failed sign-ins for unknown addresses are not recorded | They belong to nobody's history, and what people type into the email field is sometimes their password. Logs and rate limits still see them | Investigating a spray needs the logs |
| Who and where come from different places | The actor is passed explicitly, as services always did; IP and request id come from request context (AsyncLocalStorage), so no service signature grows a request object | One more thing set per request |
| No foreign keys | The record outlives the people and organizations it mentions; a cascading delete would hit the trigger anyway | Names are looked up when read, and snapshotted where a name matters (document, workspace, agent) |
| Names, roles and sizes in metadata; never text | Document contents, instructions and messages stay where their access rules are | An agent's instructions change shows which fields, not the new text |
| `audit.read` granted to existing roles by the seed | Roles are copied per organization when it is created, so a new permission must reach existing ones; the seed (and release step) adds missing permissions to default roles, never removes | Must skip edited roles once roles become editable |
| Fixed list of actions, validated on read | A typo in an action is a type error; the filter accepts only real names and groups (422 otherwise) | A new action needs a line in the list and in the web app's sentences |

## Measured
- Live: an invitation created and cancelled, the organization renamed and renamed back:
  four events, each with its actor and IP, and Verify reports the chain intact.
- Tests: 11 integration tests (one transaction with the change, append-only, edits and
  gaps detected, concurrency, permission, pagination, isolation between organizations,
  filters, sign-ins) and 9 unit tests (hashing, chains, sentences).

## Known limitations
- Removing the newest events is not detectable by the chain alone. The fix is anchoring:
  publish each chain's latest hash somewhere the database admin cannot rewrite (object
  storage with retention lock, a transparency log).
- No retention policy or export yet.
- People cannot see their own sign-in history in the app; it is recorded, not shown.
- Reading events touches `users` to show names; at scale, keep display names on the event.

## Interview notes
- *Why not just logs?* Logs are for operators and are expected to be lost; an audit log is
  for the customer's admins, must be complete, and must be trustworthy. Same transaction as
  the change is what makes it complete.
- *How do you make it tamper-evident?* Append-only at the database, plus a hash chain so
  that someone who gets around the database can still be caught; plus an external anchor for
  the end of the chain.
- *Why the advisory lock?* Without it, two transactions read the same "last event", both
  write seq N+1, and one fails on the unique index (or, without it, the chain forks).
- *What do you leave out?* Content. The log says "Ama deleted Payroll.pdf", not what it said.
