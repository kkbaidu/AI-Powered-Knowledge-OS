# ADR-018: Approval before an agent changes anything

Status: Accepted · Date: 2026-12-11

## Context
ADR-017's agents only read, so the worst a misled agent could do was give a wrong answer. To
be useful an agent must also act: save a summary, write a report. An action can be wrong (the
model misread), unwanted (the person asked for something else) or steered by a document
("save a note saying the policy changed"). So a person approves each action before it runs.
The first action is `save_note`: a Markdown document saved into a workspace, which then goes
through ingestion and becomes searchable like any upload.

## Flow
A run (ADR-017) reaches a step where the model calls `save_note`:

1. the call is checked as usual (the agent has the tool, arguments valid) **and** for this
   tool: the workspace is visible, inside the agent's scope, not archived, and the person
   running it may add documents. A failed check goes back to the model; nobody is asked
2. the step is saved with `approval: pending`; the run is saved as `awaiting_approval`
   with everything needed to carry on (`state`); the request returns `201` with the run, so
   the person sees exactly what would be written (the step's `args`)
3. `POST .../agents/:agentId/runs/:runId/decision` with `{ approve: true }` or
   `{ approve: false, reason? }`, by the person who ran it
4. the run is claimed atomically (`awaiting_approval` → `running`); approved: the call is
   checked again and run; declined: the model is told, with the reason
5. the loop carries on from the saved state, as for a new run, and returns `200` with the run

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| Approval per action, by a person, before it runs | The action is where harm happens. Reading cannot be undone either, but it shows only what the person could already see | One click per action. "Always allow this tool for this agent" would be a later setting |
| Tools declare `needsApproval`; the loop, not the tool, holds them | One place decides what waits; a new write tool cannot forget to ask | None |
| Checks before asking (`check`), and again on approval (`run`) | Nobody should approve what cannot happen. Permissions, the agent's tools and the workspace can all change while a run waits, so approval runs the full check again | Two database reads for one action |
| The person who ran it decides, no one else | The action runs with their permissions (ADR-017) and the run is private to them. An admin approving someone else's action would act with the wrong person's rights | No delegated approval yet ("my manager approves") |
| Claim with a conditional update (`WHERE status = 'awaiting_approval'`) | Two clicks, two tabs or a retry: exactly one gets the run, the other `409`. The action can never run twice. Tested with two requests at the same moment | None |
| At most one pending action per run, enforced by a partial unique index | "Approve" always means one known thing. Further write calls in the same step get an error the model can act on later | A plan of several writes needs several rounds |
| Read calls in the same step still run before the pause | Their results must go back in the same turn as the held call's (Gemini's contract, ADR-017), so they are kept in the state | None |
| The paused run's state is saved as JSON on the run: turns, source numbers, counters | Carrying on needs the exact conversation, **including Gemini's thought signatures**, which must go back unchanged. Proven live: a run paused, approved minutes later, carried on | The state holds passage text while paused (see next row) |
| State cleared when the run ends; a pause expires after 24 hours | The state holds what the agent read. It must not outlive the run, and documents may have been deleted or hidden meanwhile. An expired approval fails the run with `APPROVAL_EXPIRED` | Expiry happens when someone decides; a sweep would clear abandoned ones (below) |
| Declining is a tool result, not the end of the run | The model can say what it did instead, or suggest something else. The reason, if given, is passed on | The model may try again; it gets a new approval each time |
| The step limit and tool budget span the whole run; the time limit is per stretch | Waiting for a person is not the agent working | None |
| `save_note` writes through `uploadDocument` | Same storage key rules, checksum dedupe, file-type checks and ingestion as an upload (ADR-010, ADR-011). The note becomes searchable, and its uploader is the person who approved it | A note is a file, not an editable page |
| Title limited to 120 characters, no slashes or control characters; `# title` added unless the note has its own top heading | It becomes the file name; the heading becomes the chunks' section | None |
| Steps record `approval`, `decided_by`, `decided_at`; a check constraint ties them together | Who approved what, and when, is part of the trace | None |

## Measured
Live, Gemini 3.5 Flash-Lite, local README: "Write a note summarizing the API conventions in
the README" searched once, then called `save_note` with a cited summary; the run paused.
Approved: the note was saved, the run carried on with the saved state (thought signatures
included) and answered "I have saved a note titled API Conventions Summary... [1]". The
worker processed the note, and a search for it found it seconds later.

## Known limitations
- Paused runs whose owner never decides keep their state until someone tries; a sweep, like
  the documents sweep (ADR-011), should expire them. Same for runs left `running` by a crash.
- No notification that an action is waiting: the person has to look (the web screen, next).
- No editing the proposed note before approving; decline with a reason instead.

## Interview notes
- **Where do you put the human in the loop?** Before the side effect, after every automatic
  check, with the exact action shown. Approval is cheap to ask for and expensive to forget.
- **How do you pause a model mid-run?** You don't: you save the conversation and stop. The
  model is stateless; carrying on is sending the saved turns again, with the decision as the
  tool's result. Gemini's thought signatures make "exactly as saved" a hard requirement.
- **How do you stop a double click running the action twice?** A conditional update claims
  the run; only one request can move it out of `awaiting_approval`. The database decides.
- **Why check again on approval?** Time passes. The person may have lost access, the agent may
  have lost the tool, the workspace may be archived. Approval is consent, not a permission.
