import { sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { agentRuns, agentRunSteps } from "../db/schema/index.js";
import { APPROVAL_TTL_MS, DEFAULT_LIMITS } from "./runAgent.js";

// A run's longest quiet spell while alive is one stretch of the loop (90 s, ADR-017): every
// model call and tool call ends a step. Ten minutes without a step is a run whose process
// died (a deploy, a crash), never a slow one.
export const STALLED_AFTER_MS = Math.max(10 * 60_000, DEFAULT_LIMITS.timeMs * 4);

export const SWEEP_ERRORS = {
  stalled: "RUN_ABANDONED", // the process running it stopped
  expired: "APPROVAL_EXPIRED", // nobody decided within a day (same code as ADR-018's check)
} as const;

// Closes runs nobody will finish (ADR-021). Each run ends with the same one-way change a
// person's decision makes, so the two cannot both win: whichever moves the run first does.
export async function sweepAgentRuns(db: Database, now = Date.now()): Promise<{ stalled: number; expired: number }> {
  // Runs left `running` by a process that died. Their last sign of life is the latest step
  // written or decided; a run with no step yet counts from when it started.
  const stalled = await db.execute<{ id: string }>(sql`
    update ${agentRuns} r
    set status = 'failed', error = ${SWEEP_ERRORS.stalled}, state = null, finished_at = now()
    where r.status = 'running'
      and greatest(
        r.started_at,
        (select max(greatest(s.created_at, s.decided_at)) from ${agentRunSteps} s where s.run_id = r.id)
      ) < ${new Date(now - STALLED_AFTER_MS)}
    returning r.id`);

  // Approvals nobody answered. The run first, atomically, as claimPausedRun does; then its
  // step. The saved state goes too: it holds passage text, which must not linger.
  const expired = await db.execute<{ id: string }>(sql`
    with closed as (
      update ${agentRuns} r
      set status = 'failed', error = ${SWEEP_ERRORS.expired}, state = null, finished_at = now()
      where r.status = 'awaiting_approval'
        and exists (
          select 1 from ${agentRunSteps} s
          where s.run_id = r.id and s.approval = 'pending' and s.created_at < ${new Date(now - APPROVAL_TTL_MS)}
        )
      returning r.id
    )
    update ${agentRunSteps} s
    set approval = 'expired', decided_at = now()
    from closed
    where s.run_id = closed.id and s.approval = 'pending'
    returning s.run_id as id`);

  return { stalled: stalled.rows.length, expired: expired.rows.length };
}
