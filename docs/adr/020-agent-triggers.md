# ADR-020: Agents that run on new documents

Status: Accepted · Date: 2026-12-11

## Context
Until now an agent ran only when a person gave it a task (ADR-017). The simplest useful
workflow is: a document is uploaded and processed, an agent reads it and saves a summary.
That needs an agent to run with nobody at the keyboard, which raises the questions this ADR
answers: whose permissions, what happens to its approvals, how runs are never lost or run
twice, and how an agent that writes documents avoids setting itself off.

## What it does
- An agent that works in one workspace can be switched to **run on new documents** (web:
  the switch on the agent's page; API: `PUT` / `DELETE /agents/:agentId/trigger`).
- When a document uploaded to that workspace is ready, a run is queued for the agent with
  the task "A new document is ready … (document id …). Do your task for this document." The
  agent's instructions say what the task is (for example: read it, save a summary).
- The worker process runs it. A `save_note` pauses for approval as usual (ADR-018). The
  person it runs as finds the run in their list, marked **Auto** and **Waiting for you**.

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| A trigger runs as the person who turned it on (`agent_triggers.user_id`) | Agents have no permissions of their own (ADR-017); a run must belong to someone who can see its results and approve its actions. Turning it on needs `agent.create` and `document.read` | Runs are private, so only that person sees them. A shared "service" identity would need its own permission model |
| Their permissions are read when each run starts, not when the trigger was set | Someone demoted, suspended or removed from the workspace since must not keep acting through an agent. Leaving the organization deletes the trigger (foreign key, cascade) | A run can fail with `TRIGGER_NOT_ALLOWED` long after the trigger was set; the run says why |
| Approvals still apply to triggered runs | The document is untrusted input: a file could contain instructions aimed at the agent. Nothing it writes is saved until a person approves it | Notes wait for a person; an unanswered one expires after 24 h (ADR-018). Add an approvals inbox when there are many |
| Runs are inserted in the same transaction that marks the document ready, then queued (outbox pattern) | Postgres and Redis cannot share a transaction. If the worker crashes, or Redis is down, between the two, the run still exists as `queued`, and the sweep queues it within a minute, as documents already work (ADR-011) | A run may start a minute late |
| One run per agent and document (unique index on `agent_id, document_id`) | Processing again (after a model change, say) must not summarize the same document twice | A document that changes needs a new upload to be summarized again |
| Claiming a run is an atomic `queued → running` update | Queues deliver at least once; a second delivery finds nothing to claim (tested with two at once) | None |
| The queue never retries a run (`attempts: 1`) | A run that got halfway has already called tools; a retry would repeat them. A failure is recorded on the run, with its trace | A run lost to a crash stays `running` (as for runs started by hand; the sweep for those is still to do) |
| Documents written by agents never start runs (`documents.origin = agent`) | Without it, a summarizer's summary is a new document, which it would summarize, forever. Tested end to end, and checked live | An agent cannot react to another agent's notes. A chain of agents would need an explicit rule |
| A trigger needs an agent scoped to one workspace, and that scope cannot be removed while it is on | "Every workspace the person can see" would make one upload anywhere start runs for many agents | One trigger per agent and workspace |
| The agent worker runs one run at a time | A folder of uploads should not send dozens of runs at the model's rate limit at once | Runs wait in line; raise the concurrency with a paid model tier |
| The web refreshes an agent's runs every 5 s while one is queued or running | The run happens in the background; the person should see it arrive without reloading | Polling only while something is in flight; push (SSE) later |

## Measured
- 11 integration tests: turning on and off, permissions, the workspace rule, queueing in the
  same transaction, once per document, the sweep, a full triggered run with approval, two
  deliveries at once, a demoted person, a person who left. Removing the loop guard, or the
  claim's status check, makes a test fail (checked).
- Live, with Gemini: uploading "Holiday policy.md" to Handbook queued a run; the agent read
  the document and asked to save "Holiday Policy Summary"; approved, the note was saved as
  `origin = agent`, processed, and started no run.

## Known limitations
- No sweep yet for runs stuck in `running` after a crash (shared with ADR-017).
- Only one event (`document_ready`) and only uploads; no schedule, no "document changed".
- The run's task names the document; its content is read with the agent's tools, under the
  same limits as any run (6 model calls, 10 tool calls, 90 s).

## Interview notes
- *Who is an automated agent acting as?* The person who switched it on, with their access
  as it is at the moment of each run. That keeps one permission model and an owner for every
  run, at the cost of runs being that person's alone.
- *How do you avoid losing or doubling a job across Postgres and Redis?* The database row is
  written with the event, in one transaction; the queue is only a doorbell. A sweep rings it
  again, and an atomic claim makes a second ring harmless.
- *How do you stop an agent that writes documents from triggering itself?* Mark where each
  document came from, and only uploads by people start runs.
- *What stops a malicious upload from steering the agent?* Nothing stops it from trying. The
  agent can only read what its owner can read, and anything it wants to write waits for a
  person to approve the exact content.
