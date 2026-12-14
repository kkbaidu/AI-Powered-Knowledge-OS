# ADR-027: Workspace settings

Status: Accepted · Date: 2026-12-14

## Context
The API could rename a workspace, change who sees it, archive it and manage its members
(ADR-009), and every one of those changes is audited (ADR-025), but the web app could only
create workspaces. Owners and admins had to use the API to do anything else. Archiving was
also half-defined: uploads to an archived workspace were refused, but deleting from one was
not.

## What it does
- **Settings** in a workspace's title bar, shown to roles with `workspace.manage`, opens a
  page with three sections:
  - **Details:** name and who can see it, saved together.
  - **Members:** who is in the workspace, a remove button each, and a list of everyone else
    in the organization to add.
  - **Archive / Restore.**
- **An archived workspace is frozen:** its documents can be read, downloaded and searched,
  but nothing can be uploaded or deleted until it is restored (`409 WORKSPACE_ARCHIVED`).
  The web app hides Add files and the delete buttons there.

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| Archived means read-only, for removals as well as additions | An archive is kept as a record. If files could still leave it, "archived" would promise nothing. Restoring is one click, so a real deletion is not blocked, only made deliberate | Retention rules (delete after N years) would need their own path |
| Archived documents stay searchable | Archiving is about stopping change, not hiding knowledge; a team archives last year's handbook but still wants answers from it | A "hide from search" switch, if people ask for one |
| Members can be managed while a workspace is visible to everyone | They matter only when it is private, but setting them up before switching avoids a moment where only admins can open it. The page says so in one sentence | None |
| Name and visibility saved together; members and archiving apply at once | Typing a name needs an explicit save; adding a person or archiving is a single intentional click, and both are reversible and audited | None |
| Archive is a secondary button, not red | Red means an error or a loss in this design (DESIGN.md). Archiving loses nothing and is undone in one click | None |
| No new API for the screen | It uses the existing endpoints, so the screen adds no new access rules to get wrong: the API still checks `workspace.manage` on every change | Two requests (workspace members, organization members) to open the page |

## Measured
- Live, in the browser, on the dev stack, with a second test member in the organization:
  rename and make private (the sidebar shows the lock), add and remove the member,
  archive (the workspace moves under Archived, its upload and delete controls disappear,
  downloads stay), restore, rename back. Seven audit events, chain verified.
- 375 px wide: nothing overflows. A long name in the people list had widened the page;
  the section grid is now capped at the screen width.
- Tests: the archived-workspace integration test now also checks that a delete is refused
  and the document is still there.

## Known limitations
- Workspaces cannot be deleted, only archived.
- Adding people is one at a time, from a plain list; a large organization would want search.
- A workspace member has no role of its own (editor, reader): what someone can do comes from
  their organization role.

## Interview notes
- *Why freeze deletes too?* An archive that things can quietly leave is not an archive.
  Making the user restore first turns a casual delete into a deliberate, audited sequence.
- *Why does the UI hide buttons if the API refuses anyway?* The API is the rule; the UI only
  avoids offering what will fail. A test hits the API directly to prove the rule holds
  without the UI.
- *Where is the permission check?* In the API, on every request (`workspace.manage`). The
  web app reads the caller's permissions only to decide what to show.
