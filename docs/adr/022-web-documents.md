# ADR-022: Documents in the web app

Status: Accepted · Date: 2026-12-11

## Context
Uploading and processing documents existed only as an API (ADR-010, ADR-011). In the web
app a person could ask about documents, but not add one, see whether it was ready, or remove
it, so every demo started with `curl`. This adds that to the chat app (ADR-016) in its
existing design system, as a third view beside Chats and Agents (ADR-019).

## What it does
- The sidebar switches between **Chats**, **Documents** and **Agents**. The Documents side
  lists the workspaces the person can see (private ones marked with a lock, archived ones
  apart), with **New workspace** for those who may make them (`workspace.create`).
- A **workspace's page**: who can see it and how many documents it holds, a drop zone (or
  **Add files**), then its documents: name, kind, size, when, status, download and delete.
  An agent's note is tagged **Agent note** (ADR-020).
- Files can be dropped anywhere on the page. Each is checked first (type, size), then sent
  one at a time; a refused file stays in the list with the reason until dismissed.
- While a document is waiting or processing, the list looks again every 3 s, so it turns
  **Ready**, or **Failed** with what to do about it, without a reload.
- Buttons appear only for what the person's role allows: a Member sees and downloads, but
  cannot upload or delete. The API checks again either way.

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| A third view in the same sidebar, not a settings area | Documents are what chat and agents work from; they belong beside them, one click away | The tab labels are tighter (0.82rem) to fit three |
| Files are checked in the browser before upload, and the API checks again | A wrong type or a 30 MB file fails at once, without sending it. The rules mirror `fileTypes.ts` and live in a tested pure function (`lib/documents.ts`) | Two places to change when a type is added; the API stays the one that decides |
| One upload at a time | The API holds each file in memory (up to 20 MB) while it checks it; ten at once from one person would be 200 MB | A folder of files goes in line, not in parallel |
| The Next.js proxy accepts bodies up to 21 MB (`proxyClientMaxBodySize`) | Found in the browser: the proxy buffers request bodies and stops at 10 MB by default, so a 12 MB upload hung with no answer. 21 MB lets the API's own 413 through | Raise both together if the API limit changes |
| An upload gives up after 5 minutes | A request that never answers left the row on "Uploading" forever. 20 MB at 1 Mbit/s takes under 3 minutes | A very slow link fails a large file |
| Polling only while something is in flight, every 3 s | Processing takes seconds (ADR-011); the person is watching for it. When everything is settled nothing is fetched | Push (SSE) later, as for agent runs |
| Download fetches the file and hands the browser a blob | The access token lives in memory (ADR-016), so a plain link would be unauthenticated. The API sends it as an attachment, never rendered | The file passes through memory once |
| Deleting asks first, and says what it means | "Chat and agents will stop finding it" is the consequence a person cares about; nothing can bring it back | None |
| The API now returns a document's `origin` | So an agent's note can be told apart from an upload | None |
| "Choose files to add" on touch screens | Nothing can be dragged there; the drop wording would be wrong | None |

## Checked
- 17 unit tests for the file checks, sizes and status texts; the API's tests (279 integration,
  239 unit) pass with `origin` added.
- In the browser, light and dark, 1360 px and 390 px: a Markdown file dropped on the page
  went from Processing to Ready by itself (and, with Note writer's trigger on, started its
  run); a PNG was refused with its reason; download returned the same 137 bytes; delete
  asked, then removed it; a new private workspace opened empty with its explanation; a
  12 MB broken PDF hung before the proxy fix, and after it uploaded and showed **Failed** with
  "The file could not be opened…".
- Also found in the browser: a refused file's row followed the person into the next
  workspace. Every screen change now clears the last screen's rows and message.

## Known limitations
- No workspace settings yet: rename, archive and members exist in the API only.
- No upload progress bar; a large file shows "Uploading" until it is done.
- Polling, not push.

## Interview notes
- *Why check the file in the browser if the API checks anyway?* For the person: an instant,
  specific answer instead of a wait. Never for safety: the server is the only check that counts.
- *How did a 12 MB upload hang when the API accepts 20 MB?* The dev proxy in front of the
  API had its own, smaller limit. Every hop a request crosses has limits; the smallest wins,
  and it may not fail loudly. Testing above it found it.
- *How do you download a protected file without putting the token in a URL?* Fetch it with
  the token in the header, then give the browser the bytes as a blob to save.
