# ADR-049: Deleting an organization

Status: Accepted · Date: 2026-12-17

## Context
Pilot teams will upload contracts and policies. One of their first questions will be how to get them out again. The launch checklist had an open line: "A way to delete an organization and its data, or a written promise to do it by hand." The app could delete one document or one conversation, but not an organization.

Most of the data already went with the organization row: workspaces, documents, chunks, conversations, agents, members, invitations and Drive connections all cascade from it. A rolled-back test delete on a real organization confirmed that. What a row delete doesn't reach:
- **The files in storage.** The database forgets a document, but its file stays in the bucket.
- **Drive access.** The refresh token is deleted here, but Google still honours it until it's revoked.
- **The email outbox.** It has no foreign key, by design (ADR-036), so its rows stay. They hold addresses, and unsent invitations hold links.
- **The audit log,** which is append-only (ADR-025). A trigger refuses deletes.
- **Backups.** Old file versions are kept 30 days, and database backups 7 (ADR-033).

## Decision
- **Owner only, by typing the name.** `DELETE /organizations/:id` needs `organization.delete`, which only the Owner role holds, and the body `{ name }`.
  - A wrong name is refused (409), and an empty one fails validation (422).
  - On the Team page, the section stays closed until asked for. The delete button stays disabled until the name matches.
  - Not a browser `confirm()`, which Enter dismisses.
- **One transaction for the database:**
  1. Lock the organization, then its workspaces (`FOR UPDATE`). An upload or a Drive sync that lands meanwhile waits on the lock, then fails on the missing workspace. Without the lock, it could add a document after the files were listed, and its file would never be removed.
  2. Queue every document's file in `file_deletions`.
  3. Delete the organization's email outbox rows.
  4. Record `organization.deleted` in the audit log, with counts and no content.
  5. Delete the organization row. The database cascades the rest.
- **Files leave storage through the worker, not the request.** `file_deletions` is a small outbox: written in the same transaction as the delete, drained by the worker's sweep every minute.
  - Removals are claimed with `FOR UPDATE SKIP LOCKED` and a 5-minute lease, so two workers never take the same file.
  - A failure waits longer each time (1, 5, 30, then 60 minutes) but is never given up on. After 5 failed attempts it's logged as an error for someone to look at.
  - The table holds storage keys only, not the organization, so a deleted organization isn't named by what's left behind.
- **Drive access ends at Google,** after the commit and best effort, as disconnecting a folder already does. A Google account that still serves another connection is left alone, because a revoke ends the whole grant, not one token.
- **People keep their accounts.** Someone left with no organization sees "create an organization", and someone with others moves to the next one.
- **The audit log keeps the organization's events,** including the deletion. It records who did what, with names, never document text. That record is what shows the deletion happened. Keeping it is a retention choice the privacy notice has to state.

## Results
- Integration tests (7 new):
  - everything under the organization is gone, with the files queued and the audit trail kept;
  - Drive revoked, and left alone when the account serves another organization;
  - a wrong or empty name changes nothing;
  - an Admin is refused;
  - an outsider is refused;
  - queued files are removed, and a storage failure is retried later, not dropped.
- Totals: API 330 unit and 366 integration tests, web 74. Lint and typecheck are clean.
- In the browser, against a throwaway database: the Team page section, the typed confirmation, then deletion, after which the app moved to the owner's other organization. Two flaws were found and fixed there:
  - a CSS class name clash with the existing quiet `btn-danger` button;
  - white text on the light red of dark mode, at about 2.9:1, too low to read easily.

## Known limitations
- **No grace period or undo.** Considered and left out: a scheduler, a restore path, and a "scheduled for deletion" state on every screen, for a mistake the typed name already guards against.
- **Single-document deletes still remove their file inline, best effort.** They could move to `file_deletions` too. That's a small follow-up, not needed for the promise made here.
- **Backups:** file versions expire after 30 days and database backups after 7. Until then, the data exists in backups. The privacy notice should say "within 30 days".
- **No export before deleting.** A team that wants its files back can download them one by one today. A bulk export is separate work.

## Interview notes
- *Why not delete the files inside the request?* Postgres and S3 can't share a transaction. Delete files first, and a failed transaction leaves documents with no files. Delete them after, and a crash leaves files no row points to, invisible for good. Queuing the keys in the same transaction as the delete makes removal certain, if not immediate. It's the transactional outbox again, as for email.
- *Why lock the workspaces?* Under READ COMMITTED, an upload can commit between "list the files" and "delete the organization". Its document would cascade away with the rest, but its file wouldn't be in the list. Locking the workspaces makes the upload's foreign-key check wait. When it resumes, the workspace is gone, so it fails, and the upload cleans up its own file.
- *Why keep audit events of a deleted organization?* They are the evidence: who deleted it, when, and how much went with it. They hold no document content. Deleting them would also break the hash chain that makes tampering detectable (ADR-025).
- *Why revoke after the commit, not before?* Revoking is a call to Google and can't be rolled back. If the transaction failed after a revoke, the organization would remain with a dead Drive connection.
