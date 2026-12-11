# ADR-019: Agents in the web app

Status: Accepted · Date: 2026-12-11

## Context
Agents (ADR-017) and approvals (ADR-018) existed only as an API. A person needs to make an
agent, give it a task, see what it did, and approve or decline the one thing it may change.
This extends the chat app (ADR-016) and its design system; it is not a new product surface.

## What it does
- The sidebar switches between **Chats** and **Agents**. The Agents side lists the
  organization's agents, with **New agent** for those who may make them (`agent.create`).
- An **agent's page**: its description, where it works, what it can do, its instructions
  (folded), a box to give it a task, and the person's own runs with their status.
- A **run**: the task, one line per step ("Searched “refund approval” · 6 passages", "Read
  README.md"), then the answer with numbered sources that open the same side panel as chat.
- An **approval**: when a run waits, the exact note the agent wants to save, with
  **Approve and save** and **Decline**, which takes an optional reason for the agent.
- Making and editing an agent: name, description, instructions, one workspace or all, tools.
  Deleting asks first. People without `agent.execute` see why Agents is empty.

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| Agent pages (agent, then its runs), picked from three layouts | Agents are few and reused; a run makes sense next to the agent that made it. The others: an approvals inbox, or runs shown as a chat thread | Waiting approvals are found per agent, not in one inbox. Add an inbox once agents run without a person present (5d) |
| Steps are described in plain language from the trace, never tool names or JSON | A person reads "Searched “x” · 6 passages", not `search_documents({"query":…})`. The wording is in a pure function with tests (`lib/agentSteps.ts`) | New tools need a sentence there; unknown ones fall back to "Called x" |
| The approval shows the note's full title and text, not a summary | The person approves exactly what will be written. Nothing else in the run asks anything | A very long note scrolls inside the box |
| Declining is not shown as a failure | The person chose it; the step reads "You declined this", in the normal colour. Red is kept for errors | None |
| The approval box is keyed by its step | Found in the browser: after a decline the agent asked again, and the new request opened with the old decline form and reason still filled in | None |
| A run is one request that ends when the run ends or pauses, with Stop | The API does not stream agent steps (ADR-017). The page says it can take up to 90 s | Steps appear all at once. Stream them over SSE as chat does |
| Next.js proxy timeout raised to 120 s (`experimental.proxyTimeout`) | The rewrite proxy gives up after 30 s by default (read in Next.js's `proxy-request.js`), but a run may take 90 s | Read in the source; no run in testing took longer than about 15 s |
| Permissions come from `GET /organizations/:id` | The page hides what the person cannot do instead of letting them hit a 403 | The API still checks every request |
| No URL per agent or run | Kept to the chat app's single page | A reload returns to the first agent. Add routes when links to a run are needed |

## Checked in the browser
Against the real API and Gemini: a run that searched twice and paused; Decline with a reason
(the agent rewrote the note as asked and asked again); Approve (the note was saved and the
run finished with three cited sources); a finished run; New agent and Edit (saved, 200);
the phone layout, where a long hint under the task box pushed the Run button off screen
until it was allowed to shrink.

## Known limitations
- Answers show Markdown as plain text (`**bold**`), as in chat (ADR-016).
- A run in progress is lost from view if the page reloads; it continues on the server and
  appears in the list when done.
- ~~Runs left `running` by a server restart stay that way.~~ Closed by the sweep (ADR-021),
  and the page says why.

## Interview notes
- *Why not show the model's raw tool calls?* They are for debugging, not for the person who
  asked. The trace keeps them; the page translates them.
- *How does the person know what they approve?* The approval shows the exact arguments the
  tool will run with, and the API re-checks them when approved (ADR-018).
- *What did testing in a browser find that unit tests did not?* A form whose state leaked
  into the next approval, and a layout that broke at phone width.
