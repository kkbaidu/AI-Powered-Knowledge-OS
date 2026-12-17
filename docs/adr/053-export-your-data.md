# ADR-053: Downloading a copy of your data

Status: Accepted · Date: 2026-12-17

## Context
The privacy notice (ADR-050) said a copy of your data was available by writing in, which meant someone running SQL by hand. Account deletion became self-service in ADR-051. A copy is the other half of the same right (data portability, GDPR article 20). A pilot team will also want to know they can take their history with them before trusting Atlas with it.

The question that shapes the design is whose data is whose:
- **The person's:** what they asked, what they were answered, how they rated it, the agents they ran, and how their account is used.
- **The organization's:** the documents those answers came from, which are the team's contracts and policies. One member leaving with a copy of every cited passage would be a leak the organization never agreed to.

## Decision
- **`GET /auth/me/export`** returns one JSON file (`atlas-export-YYYY-MM-DD.json`, `Content-Disposition: attachment`, `Cache-Control: no-store`). It holds:
  - `account`: email, name, status, created, and how they sign in (password: yes/no; Google: the linked address).
  - `sessions`: device, IP, signed in, last used, ended.
  - `organizations`: name, role, status, joined, and whether they own it.
  - `conversations`: in each organization and workspace, every message.
    - Each answer carries its `sources`: number, document name, section, page.
    - Each answer carries the person's `feedback`, if they rated it.
  - `agentRuns`: the agent, input, output, status, errors, times.
  - `accountEvents`: their own audit chain, i.e. sign-ins, password resets, exports.
- **Sources are named, not quoted.** The cited text stays with the organization; the export says where it came from. A source whose document was deleted since keeps its number, with nothing to name.
- **Never secrets.** No password hash, refresh-token hashes or Google subject id. A test checks the file contains none of them.
- **Only the person's own data.** Conversations are selected by their own user id, so an owner's export holds none of their members' conversations, and the reverse. A test checks it.
- **One consistent snapshot:** a read-only, repeatable-read transaction. A conversation being written during the export is in it whole or not at all.
- **JSON, not a zip of Markdown files.** It is machine-readable, which is what portability asks for, it's one request, and the format is versioned (`format`, `version`) so it can change without breaking readers. A readable rendering can come later.
- **Guarded like other account actions:**
  - the strict session check and the sign-in limit per IP, since it reads a lot;
  - each export recorded as `account.exported` on the person's own audit chain, with IP and request id. A stolen session copying out someone's history leaves a trace they can see in their next export.
- **In the app:** "Your data" on Your account, above "Delete your account", saying what's in the file and what isn't. It is also on the no-organization page, so someone about to delete their account can take a copy first. Downloading fetches the file and hands it to the browser, as documents do, because a link can't carry the access token.
- **The privacy notice** now points to it, and says the organization's document text isn't included and why.

## Results
- Integration tests (5 new):
  - the whole file: headers, account, organizations, a conversation with sources (one of them from a deleted document) and feedback;
  - no secrets and none of the organization's text;
  - only the caller's own conversations;
  - recorded on the audit chain, and visible in the next export;
  - signing in required.
- Totals: API 330 unit and 382 integration tests, web 75. Lint and typecheck are clean.
- In the browser, with a seeded account: the section, the download (200, a file handed to the browser), the server log ("1 conversation") and the audit chain (`auth.signed_in`, then `account.exported`).

## Known limitations
- **Built in memory.** Fine at pilot scale, where one person has hundreds of messages. A heavy user over years would need a streamed response or a background job that emails a link.
- **No uploaded files.** Documents someone uploaded belong to their organization and stay there. An organization-level export, for an owner, is a separate feature.
- **No readable rendering.** JSON is portable but not pleasant to read. A Markdown or HTML view of the conversations would be a small addition.

## Interview notes
- *Why not include the cited passages, so the answers make sense on their own?* Because the export is the person's right, and the passages are the organization's property. Including them would turn "my data" into "a copy of every document I ever asked about". Naming the source keeps the answer checkable by anyone who still has access, and leaks nothing to someone who doesn't.
- *Why audit a read?* Most reads aren't worth an event. This one copies a person's whole history out of the system in one request, which is exactly what an attacker with a stolen session would do. Recording it costs one row and gives the person a way to notice.
- *Why repeatable read?* The export is several queries. Under the default read committed, a message saved between two of them could appear without its conversation, or the other way round. One snapshot makes the file internally consistent, and read-only means it never blocks writers.
