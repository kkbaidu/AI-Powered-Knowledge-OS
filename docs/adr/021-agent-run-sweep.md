# ADR-021: Closing agent runs nobody will finish

Status: Accepted · Date: 2026-12-11

## Context
Two kinds of agent run could be stranded (ADR-017, ADR-018, ADR-020):

- **Stalled:** left `running` when the process running it stopped (a deploy, a crash). It
  showed as running forever.
- **Abandoned:** paused for an approval nobody gives. The 24-hour limit was only checked when
  someone finally decided, so the run said "Waiting for you" forever and kept its saved
  state, which holds passage text that was meant to be short-lived.

## What it does
The worker's existing sweep (every minute, ADR-011) now also calls `sweepAgentRuns`:

- A `running` run with no sign of life for **10 minutes** is closed as `failed`, error
  `RUN_ABANDONED`. Its last sign of life is the latest step written or decided, else its start.
- An `awaiting_approval` run whose pending step is **over 24 hours** old is closed as
  `failed`, error `APPROVAL_EXPIRED`. Its step becomes `expired`, with no decider.
- Both clear the saved state. The web app explains both errors.

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| Ten quiet minutes means dead | A live run writes a step at the end of every model or tool call, and one stretch of the loop is limited to 90 s (ADR-017). Ten minutes is several times that: a slow run is never cut off | A dead run looks alive for up to ten minutes. A heartbeat column would shorten that, at a write per few seconds |
| "Sign of life" includes a decision's time, not only steps | A paused run claimed by an approval keeps its old steps; the decision is what shows it is alive again (tested) | None |
| Expiry closes the run first, atomically (`awaiting_approval → failed`), then marks the step | Same one-way change as `claimPausedRun` (ADR-018): if a person approves at the very moment the sweep runs, exactly one of them wins. Marking the step first could leave an approved run whose step says expired | Two statements in one query (a CTE) |
| Expired runs are `failed`, as the lazy check already did | One meaning for `APPROVAL_EXPIRED`, whichever notices first. The lazy check stays for the minute between sweeps | None |
| The sweep runs in the worker, for runs from both processes | Only the worker runs on a timer; the database is the shared truth, as for documents | Without a worker running, nothing is closed |
| Closed, not retried | A stalled run may have called tools already; repeating them is worse than stopping (ADR-020) | The person starts it again |

## Measured
- 5 integration tests: expiry after a day (run, step, state); no approval after expiry; left
  alone within the day and once decided; a stalled run closed; a recent step or a recent
  decision keeps a run. Dropping the decision time from the sign of life, or reversing the
  24-hour comparison, makes tests fail (checked).
- Live: a run inserted as an hour stale was closed by the running worker within a minute.

## Interview notes
- *How do you tell a slow job from a dead one without a heartbeat?* Bound the slowest
  possible gap between writes (here 90 s), then wait several times that.
- *Why does the order of two updates matter?* Because a person can act at the same moment.
  Making the first change the one-way state transition that everyone else also uses turns
  the race into "one wins", which the rest of the code already handles.
