# ADR-043: Google Drive folders, synced into a workspace

Status: Accepted · Date: 2026-12-16

## Context
Teams keep their policies and handbooks in Google Drive, not on their laptops. Uploading copies by hand means Atlas answers from whatever version someone last remembered to upload. That breaks the release's promise of answers people can trust.

The first release's promise (`docs/product/first-release.md`, feature 5): connect a Drive folder to a workspace; new and changed files sync and are indexed again; files removed from the folder disappear.

## What it does
- **Connecting.** In a workspace's settings, people who may manage integrations (`integration.manage`: Owner and Admin) press **Connect Google Drive**.
  - Google asks for read-only access to Drive.
  - Back in Atlas, they browse their folders (My Drive and shared drives) and choose one.
- **Syncing.** The worker brings the workspace in step with the folder and the folders inside it:
  - right after a folder is chosen;
  - every 15 minutes after that;
  - and whenever someone presses **Sync now**.
- **What a sync does to each file:**
  - a new file is downloaded and added as a document, then processed like an upload;
  - a changed file is added as a new document, then the old one is removed, so search never has a gap;
  - a renamed file has its document renamed, with no download;
  - a removed file has its document removed;
  - a file Atlas can't use is left out and listed with the reason: the wrong type, over 20 MB, the same bytes as another document, or a failed download (tried again next time).
- **Types.** PDF, Word, text and Markdown, as for uploads. Google Docs are exported as Word, which keeps their headings. Images (ADR-055), slides (ADR-060) and spreadsheets (ADR-061) were added later.
- **Synced documents are changed in Drive, not in Atlas.**
  - They say "From Google Drive" and have no delete button.
  - The API refuses to delete one (`409 DOCUMENT_SYNCED`), since the next sync would bring it back.
- **Disconnecting** removes the folder's documents and the connection, and revokes Google's grant. The files stay in Drive.
- **When it stops.** A sync stops, and the page asks someone to connect again, when:
  - Google refuses the token (revoked, or the 7-day expiry of an unverified app);
  - or the person who connected it may no longer manage integrations, has left, or can no longer see the workspace.
- **API**, under `/organizations/:id/workspaces/:id/drive`, all `integration.manage`:
  - `GET` the status;
  - `POST /connect`;
  - `GET /folders?parent=`;
  - `PUT /folder`;
  - `POST /sync`;
  - `DELETE`.
  - Google returns to `/api/v1/connectors/google-drive/callback`.
- **Data** (migration `0019`):
  - `drive_connections`: one per workspace, holding the account, the sealed token, the folder, the status, and the sync times.
  - `drive_files`: one row per Drive file seen, with its document or why it was left out.
  - Documents gain the origin `google_drive`.

## Decisions
| Decision | Chosen | Instead of | Why |
|---|---|---|---|
| Scope | `drive.readonly`, with Atlas's own folder browser | `drive.file` with Google's Picker | `drive.file` only sees files the user picks one by one, or creates. It can't see a file a colleague adds to the folder next week, and seeing those is the whole feature. Read-only is the narrowest scope that works. Its cost is Google's verification for a public launch (see Known limitations). |
| Finding changes | List the folder tree and compare it with what Atlas holds | Drive's changes feed (`changes.list` with a page token) | The changes feed covers the user's whole Drive, not one folder. A file moved out of the folder shows only as a parent change, and a missed token means a full re-scan anyway. Listing is simple, always correct, and free at this size: 2,000 files is a few requests. The feed is the optimisation for later. |
| What "changed" means | Drive's MD5 checksum; a Google Doc has none, so its modified time. Atlas also compares the downloaded bytes with the document's checksum | Modified time for everything | The checksum ignores renames and other changes that leave the content alone, so nothing is downloaded needlessly. For a Google Doc, comparing the bytes catches a modified time that moved without an edit, and only the record is updated. |
| Changed file | Add the new document first, then remove the old one | Replace in place | Uploads are immutable and checksummed (ADR-011), and processing takes seconds. Adding first means a question asked mid-sync still finds an answer. The cost is a few seconds in which both versions can be cited. |
| Whose authority | A sync acts as the person who connected it, and is checked against them on every run | A workspace-level service identity | Their Google account is what reads the files, so the documents are uploaded as them, and the audit trail says so. If they leave, or lose the right, the sync stops instead of quietly continuing on a former colleague's access. |
| The OAuth round trip | A short-lived, sealed, HttpOnly cookie holds the state, PKCE verifier, user, organization and workspace; it is used once; access is checked again on return | Keep the attempt in Redis; trust the workspace in the URL | It is the same pattern as Google sign-in (ADR-039). Sealing (AES-GCM, bound to its purpose) means the browser can neither read it nor swap the workspace. The state check stops someone finishing their own connection in your browser. |
| Storing the token | AES-256-GCM with a separate `CONNECTOR_SECRET_KEY`, its purpose as associated data, and a `v1.` prefix | Plain text in Postgres; a cloud KMS | A database dump alone doesn't expose anyone's Drive, and the prefix leaves room to rotate the key later. KMS is the production upgrade; the code only sees `seal` and `open`. |
| Revoking | Only when no other connection uses the same Google account (Calendar included, since ADR-059) | Always revoke on disconnect | Google's revoke ends the whole grant between that account and Atlas, not one token. Revoking for one workspace would silently stop every other workspace connected with the same account. |
| Scheduling | The worker claims one due connection with `UPDATE … WHERE id = (SELECT … FOR UPDATE SKIP LOCKED)`, under a 10-minute lease that a heartbeat renews | A BullMQ repeatable job per connection | The database already knows what is due, and a claim can't be lost or doubled. Several workers share the work without coordinating. A crashed worker's lease expires, and another picks the sync up. Sync now just marks the row. |
| Where a sync runs | In the worker, one at a time | In the API request | A first sync can take minutes, and Google can be slow. The page shows progress by polling the status, the same way documents show processing. |
| Syncing My Drive itself | Not offered: a folder must be chosen | Allow it | Syncing someone's whole drive into a team workspace is almost always a mistake, and once indexed, the files are searchable by everyone in the workspace. |

## Results
- **Unit tests:**
  - `secretBox`: round trip, tampering, wrong purpose;
  - `importAs`: the type to extension mapping, safe names, too large;
  - `contentKeyOf`;
  - `planSync`: new, unchanged, changed, renamed, removed, newly unusable, duplicates left alone, failed downloads retried;
  - walking the folder tree;
  - web: reading the return address, messages, counts.
- **Integration tests** (real Postgres, with a fake Google Drive):
  - the full connect round trip; the token is stored sealed; folders and shared drives are listed;
  - a return without this browser's cookie, with the wrong state, or with a forged cookie, a cancel, and a consent without Drive are all refused;
  - only Owners and Admins can connect; the API says when Drive isn't configured;
  - a sync goes through subfolders, exports Google Docs, and leaves out an image;
  - changed files are replaced, renames happen in place, removed files go, and only the changed file is downloaded;
  - a failed download is kept and retried; synced documents can't be deleted;
  - a revoked token stops the sync, and reconnecting resumes it; a demoted connector stops it;
  - one worker at a time per connection;
  - disconnecting removes the documents and revokes, except while another workspace uses the account.
- **Totals:** API 315 unit and 353 integration tests; web 74 tests.
- **In the browser** (local, test account, at phone width, in dark and light mode):
  - the return from Google opens that workspace's settings;
  - the folder picker (with the folder list stubbed in the page), syncing, the counts and the list of what was left out, and the reconnect notice (from database rows);
  - "From Google Drive" in the document list;
  - Connect produces Google's address with the read-only scope, offline access, PKCE and the callback.
- **Found and fixed along the way:**
  - Revoking on disconnect would have ended other workspaces' syncs on the same account.
  - A cancelled connection showed a red error. Cancelling was the person's own choice, so it now says nothing.
  - The folder picker offered to sync the whole of My Drive.

## Later change: naming a disabled Drive API
Setting up Drive on a new machine showed a gap. If the Google Drive API is turned off in the Cloud project, Google answers every Drive call with 403. Atlas turned any Drive failure in the folder picker into "That folder can't be opened". That sent people looking for a problem with the folder when the fault was in the server's setup.

- **Read Google's reason.** A 403 whose reason is `accessNotConfigured` or `SERVICE_DISABLED` becomes its own code, `drive_api_disabled`. Other 403s, such as no access to a file, stay `drive_unavailable`.
- **Answer by who can fix it.** The folder routes answer:
  - 404 `DRIVE_FOLDER_NOT_FOUND` only when the folder is really gone (the person can choose another);
  - 503 `DRIVE_API_DISABLED` for the disabled API (whoever runs Atlas must enable it);
  - 502 `DRIVE_UNAVAILABLE` for anything else from Google.
- **A sync that hits it stops with that code**, and the page says the same thing.
- **Tests:** unit tests feed Google's real error shapes to the client. An integration test checks that a missing folder and a disabled API give different answers.

## Later change: the way back when access ends
Reconnecting a real account showed a dead end. The folder picker found that Google had ended the access and said "Connect again", but the button only appeared after reloading the page. The API had already marked the connection; the picker showed the refusal's message and never told the section around it. "Sync now" had the same gap when the access had ended while the page was open.

- **The page loads the connection again** when the API answers `DRIVE_ACCESS_REVOKED` or `DRIVE_NOT_ACTIVE`. The status, the reason and the button then come from one place, the server. Setting the status in the page instead would save a request, but would keep a second copy of the server's rules.
- **Tests:** an integration test checks that a refused token while browsing answers with that code and marks the connection, and a web test covers which refusals count. Both buttons were checked in the browser with the Drive answers stubbed.
- **Interview note.** *Why reload instead of showing the error?* The error means the page's picture is out of date. A message on top of an old picture offers actions that can't work, and hides the one that can.

## Known limitations
- **Google verification.** `drive.readonly` is a restricted scope. Until Google verifies the app, which includes a yearly security assessment:
  - only the test users listed in Google Cloud (up to 100) can connect;
  - their tokens expire after 7 days, which is why the reconnect state exists.

  For the first pilot teams this is acceptable. A public launch needs the verification.
- **On AWS, off until its secrets exist.** ADR-045 passes the Google client and `CONNECTOR_SECRET_KEY` to the API and worker, behind a `cdk.json` switch.
- **One folder per workspace, and one account per folder.**
- **Limits:** 2,000 files and 500 folders a folder, each file up to 20 MB. Past the file limit, the page says only the first 2,000 are synced.
- **Up to 15 minutes behind.** Drive's push notifications (`files.watch`) would make it near real time. They need a public HTTPS endpoint and channel renewal.
- **Shared drive permissions aren't mirrored.** Everyone who can see the workspace can read what the folder brings in, whatever their own Drive access. The connect screen says it publishes the folder to the workspace. Per-document permissions are a later, larger feature.
- **Sheets, Slides and images are left out**, as for uploads.

## Interview notes
- *Why not the changes API?* It's the right tool for a whole Drive, not for one folder. For a folder of hundreds of files, listing is a handful of requests and can't drift out of step. If a team had 50,000 files, I'd switch to `changes.list` with a stored page token, and do a full listing now and then to repair any drift.
- *What happens if two workers run?* Each claims a different connection: `FOR UPDATE SKIP LOCKED` skips rows another transaction holds, and the claim is a single statement. If a worker dies mid-sync, its lease runs out after 10 minutes and another worker takes over. The sync is idempotent, because it compares the folder with `drive_files`, so running a sync twice does no harm.
- *How do you keep the refresh token safe?* It is encrypted with a key that is not in the database, bound to its purpose, never sent to the browser, and revoked on disconnect. The OAuth attempt cookie is sealed the same way, so it can't be read or swapped for another workspace. In production I'd move the key to KMS, and rotate it using the version prefix.
- *Why act as the connecting user?* Their Google account is what reads the files, so their permissions are what Atlas really has. Tying the sync to their Atlas permissions closes the gap where an ex-admin's Drive would keep feeding a workspace. It also makes the audit trail honest: the documents show who brought them in.
- *Why not show Google's own error message?* It names the Cloud project and links to its console, which is the server operator's business, not the workspace's. The code is enough to say what is wrong and who can fix it.
- *What would you do about permissions in Drive?* Today the folder's contents are published to the workspace, which is the model a team expects for a policies folder. Mirroring Drive's sharing per document would mean storing the readers of each document, and filtering search by them. That is a real design change to retrieval, so I left it out of this step on purpose.
