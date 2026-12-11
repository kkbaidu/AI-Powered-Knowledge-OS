import { logger } from "../logger.js";
import { findMembership } from "../organizations/organizations.repository.js";
import type { WorkspaceViewer } from "../workspaces/workspaces.repository.js";
import { findAgent, type AgentRun } from "./agents.repository.js";
import { DEFAULT_LIMITS, startRun, type AgentDeps, type AgentLimits } from "./runAgent.js";
import { claimQueuedRun, failQueuedRun } from "./triggers.repository.js";

// Why a queued run did not start. Codes, like the loop's own (see errorCode in runAgent.ts).
export const TRIGGER_ERRORS = {
  notAllowed: "TRIGGER_NOT_ALLOWED", // the person it runs as lost access or the permission
  agentGone: "AGENT_UNAVAILABLE", // the agent is out of their reach now
} as const;

// Runs one run a trigger queued, as the person the trigger runs as. Their permissions are
// read now, not when the trigger was set: someone removed from a workspace or demoted since
// gets no runs on their behalf. Safe to call twice for the same run: only one call claims it.
export async function runQueued(
  deps: AgentDeps,
  runId: string,
  signal: AbortSignal,
  limits: AgentLimits = DEFAULT_LIMITS,
): Promise<AgentRun | null> {
  const { db, agentModel } = deps;
  const run = await claimQueuedRun(db, runId, agentModel.model);
  if (!run) return null; // already taken, or gone with its agent
  const log = logger.child({ runId, agentId: run.agentId });

  const membership = await findMembership(db, { organizationId: run.organizationId, userId: run.userId });
  const permissions = new Set(membership?.status === "active" ? membership.permissions : []);
  if (!permissions.has("agent.execute") || !permissions.has("document.read")) {
    log.warn("Triggered run not started: the person it runs as may no longer run agents");
    await failQueuedRun(db, run.id, TRIGGER_ERRORS.notAllowed);
    return null;
  }
  const viewer: WorkspaceViewer = { organizationId: run.organizationId, userId: run.userId, permissions };
  const agent = await findAgent(db, viewer, run.agentId);
  if (!agent) {
    log.warn("Triggered run not started: the agent is no longer visible to the person it runs as");
    await failQueuedRun(db, run.id, TRIGGER_ERRORS.agentGone);
    return null;
  }
  return startRun(deps, viewer, agent, run, signal, limits);
}
