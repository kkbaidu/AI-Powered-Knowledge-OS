# ADR-010: Document upload and storage

Status: Accepted · Date: 2026-12-08

## Context
Documents are what Atlas searches and answers from. This step accepts a file, stores it and
records it. Extracting text and creating embeddings happens later, in a background worker.

## Flow
`POST .../workspaces/:workspaceId/documents`, with the file as the request body and its
percent-encoded name in `X-File-Name`:

access checks → name check → read the body (20 MB limit) → check the content → store the
file in S3 → save the row with status `uploaded`

| Endpoint | Permission |
|---|---|
| Upload | `document.create` (Owner, Admin, Developer) |
| List, read, download (`/:documentId/content`) | `document.read` (everyone) |
| Delete | `document.delete` (Owner, Admin) |

All of them first pass the workspace visibility check (ADR-009).

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| Upload through the API, not signed S3 URLs | One request. The content is checked before it is accepted, and there are no half-finished uploads to clean up | The API holds the file in memory. Move to signed URLs when files exceed about 20 MB or uploads crowd out other traffic |
| Store the file first, then the row | Postgres and S3 cannot share a transaction. A crash in between leaves an unused file, not a document that fails to open | Unused files need an occasional cleanup |
| Delete the row first, then the file | Same reasoning in reverse | Same |
| The server decides the file type from extension and content | The client's `Content-Type` is only a claim | Checks how a file starts, not that it is safe |
| Storage paths use only ids we generated | A name like `../../x` can never steer where a file is stored | Files are not readable by name in the MinIO console |
| Same content once per workspace (SHA-256, unique index) | It would be processed and paid for twice, and appear twice in search results | Two names for one file are not possible in a workspace |
| Downloads go through the API as attachments with `nosniff` | Access is checked every time, and an uploaded file never runs in the browser | API bandwidth |
| File name in a header, not the URL | URLs are logged, and "Layoffs 2027.pdf" is confidential by itself | Slightly unusual for API clients |
| AWS S3 SDK, not the MinIO client | The same code works with MinIO locally and S3 in production | A larger dependency |
| Storage is not part of the readiness check | If MinIO is down, sign-in and search should keep working | Uploads and downloads return 500 until it is back |
| Creating the bucket is a setup step (`storage:init`) | Like migrations: the API does not change infrastructure when it starts | One more command to run |

Supported for now: `.pdf`, `.docx`, `.txt`, `.md`.

## Known limitations
- No virus scanning, and no storage quota or upload rate limit per organization.
- Several 20 MB uploads at once use that much memory each.
- The app uses MinIO's root account over plain HTTP. Production needs its own limited
  credentials and TLS.
- Deleting a workspace or organization would leave its files in storage. Neither can be
  deleted through the API yet.
- No document versions, and the list is not paginated.

## Interview notes
- **How do you keep S3 and Postgres consistent?** You cannot do it atomically, so choose
  which leftover you can live with. Writing the file first means the worst case is wasted
  space, never a broken document.
- **Why not signed URLs?** They are right for large files. They also need a second request
  to confirm the upload, a check after the fact, and cleanup for uploads nobody finished.
- **How can an upload attack you?** Huge bodies (limit, after the access checks), disguised
  types (content check), path traversal (generated keys), scripts that run in the browser
  (attachment and `nosniff`).
