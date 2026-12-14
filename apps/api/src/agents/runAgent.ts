import { recordAudit } from "../audit/audit.js";
import type { AgentModel, AgentTurn, ModelPart } from "../ai/agentModel.js";
import { ChatModelError } from "../ai/geminiChat.js";
import { citedNumbers } from "../chat/prompt.js";
import type { DocumentDeps } from "../documents/documents.service.js";
import { logger } from "../logger.js";
import type { SearchDeps } from "../search/search.service.js";
import type { WorkspaceViewer } from "../workspaces/workspaces.repository.js";
import { recordAgentRun } from "../telemetry/index.js";
import { decideStep, finishRun, insertRun, insertStep, pauseRun, type Agent, type AgentRun } from "./agents.repository.js";
import { agentSystemPrompt } from "./prompt.js";
import { prepareCall, runPrepared, SourceRegistry, TOOLS, type ToolContext } from "./tools.js";

export interface AgentDeps extends SearchDeps, Partial<Pick<DocumentDeps, "storage" | "documentQueue">> {
  agentModel: AgentModel;
}

// Hard limits. A model can loop (search, search again, search again...) and every step
// costs money and time, so the loop, not the model, decides when it ends.
export interface AgentLimits {
  modelCalls: number; // the last one may not call tools, so the run always ends with an answer
  toolCalls: number;
  timeMs: number; // per stretch of running: a wait for approval does not count
}
export const DEFAULT_LIMITS: AgentLimits = { modelCalls: 6, toolCalls: 10, timeMs: 90_000 };

// How long an action may wait for a decision. After that the run fails: the documents it
// read may have changed, and its saved state holds their text.
export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

type ToolResult = Extract<AgentTurn, { role: "tool" }>["results"][number];

// Everything needed to carry on a run paused for approval, saved in agent_runs.state.
export interface RunState {
  turns: AgentTurn[]; // with Gemini's thought signatures, which must go back unchanged
  sources: string[]; // chunk ids in source-number order
  modelCalls: number;
  toolCalls: number;
  usage: { inputTokens: number; outputTokens: number };
  position: number; // the next step's position
  held?: {
    stepPosition: number;
    callIndex: number; // which call of the last model turn waits
    results: (ToolResult | null)[]; // the step's other results, already run
    pausedAt: number;
  };
}

export type Decision = { approved: true } | { approved: false; reason?: string | undefined };

// Starts a run: a new task for the agent.
export async function runAgent(
  deps: AgentDeps,
  viewer: WorkspaceViewer,
  agent: Agent,
  input: string,
  signal: AbortSignal,
  limits: AgentLimits = DEFAULT_LIMITS,
): Promise<AgentRun> {
  const run = await insertRun(deps.db, {
    agentId: agent.id,
    organizationId: viewer.organizationId,
    userId: viewer.userId,
    input,
    model: deps.agentModel.model,
  });
  return startRun(deps, viewer, agent, run, signal, limits);
}

// Runs a run that exists already, from its input: a new one, or one a trigger queued.
export function startRun(
  deps: AgentDeps,
  viewer: WorkspaceViewer,
  agent: Agent,
  run: AgentRun,
  signal: AbortSignal,
  limits: AgentLimits = DEFAULT_LIMITS,
): Promise<AgentRun> {
  const state: RunState = {
    turns: [{ role: "user", text: run.input }],
    sources: [],
    modelCalls: 0,
    toolCalls: 0,
    usage: { inputTokens: 0, outputTokens: 0 },
    position: 0,
  };
  return drive(deps, viewer, agent, run.id, state, signal, limits);
}

// Carries on a run the caller has claimed (see claimPausedRun): applies the decision to the
// held action, then runs the loop again from where it stopped.
export async function continueRun(
  deps: AgentDeps,
  viewer: WorkspaceViewer,
  agent: Agent,
  run: AgentRun,
  decision: Decision,
  signal: AbortSignal,
  limits: AgentLimits = DEFAULT_LIMITS,
): Promise<AgentRun> {
  const state = run.state as RunState;
  const held = state.held!;
  if (Date.now() - held.pausedAt > APPROVAL_TTL_MS) {
    await decideStep(deps.db, { runId: run.id, position: held.stepPosition, approval: "expired", decidedBy: viewer.userId });
    return finishRun(deps.db, run.id, { status: "failed", output: null, error: "APPROVAL_EXPIRED", ...state.usage }, []);
  }
  return drive(deps, viewer, agent, run.id, state, signal, limits, decision);
}

// The agent loop, by hand: ask the model; if it asks for tools, run them and give it the
// results; repeat until it answers or a limit is reached. Every step is saved as it happens.
// A tool that changes something is not run: the run pauses until a person decides.
async function drive(
  deps: AgentDeps,
  viewer: WorkspaceViewer,
  agent: Agent,
  runId: string,
  state: RunState,
  signal: AbortSignal,
  limits: AgentLimits,
  decision?: Decision,
): Promise<AgentRun> {
  const { db, agentModel } = deps;
  // With the runner's permissions, never the author's: an agent shared by an admin cannot
  // show a member anything the member could not open, or write where they could not.
  const context: ToolContext = {
    deps,
    scope: { viewer, ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}) },
    sources: new SourceRegistry(state.sources),
  };
  // The agent's current settings: a tool removed while a run waited is gone for it too.
  const tools = agent.tools.filter((name) => Object.hasOwn(TOOLS, name)).map((name) => TOOLS[name as keyof typeof TOOLS].declaration);
  const system = agentSystemPrompt(agent.instructions, limits);
  const timeout = AbortSignal.timeout(limits.timeMs);
  const deadline = AbortSignal.any([signal, timeout]);
  let answer = "";
  let failure: unknown;

  try {
    if (state.held && decision) await settleHeld(db, runId, context, agent, state, decision, viewer.userId);

    for (;;) {
      const allowTools = state.modelCalls + 1 < limits.modelCalls && state.toolCalls < limits.toolCalls;
      const started = Date.now();
      const response = await agentModel.generate({ system, turns: state.turns, tools, allowTools }, deadline);
      state.modelCalls++;
      state.usage.inputTokens += response.usage.inputTokens;
      state.usage.outputTokens += response.usage.outputTokens;

      const text = response.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
      // A model told it may not call tools sometimes still tries; those calls are ignored.
      const calls = allowTools ? callsIn(response.parts) : [];
      await insertStep(db, { runId, position: state.position++, kind: "model", text: text || null, durationMs: Date.now() - started });
      state.turns.push({ role: "model", parts: response.parts });

      if (calls.length === 0) {
        answer = text.trim();
        break;
      }

      const results: (ToolResult | null)[] = [];
      let held: RunState["held"];
      // One at a time: they are quick reads, and the trace stays in the order they ran.
      for (const [i, c] of calls.entries()) {
        deadline.throwIfAborted();
        const began = Date.now();
        const step = { runId, position: state.position++, kind: "tool" as const, tool: c.name, args: c.args };
        const reply = (output: Record<string, unknown>) => ({ ...(c.id ? { id: c.id } : {}), name: c.name, output });

        if (state.toolCalls >= limits.toolCalls) {
          const error = "Tool call limit reached. Answer with what you have.";
          await insertStep(db, { ...step, result: null, error: "TOOL_LIMIT", durationMs: 0 });
          results.push(reply({ error }));
          continue;
        }
        const prepared = await prepareCall(context, agent.tools, c.name, c.args);
        if ("error" in prepared) {
          // The model's mistake, caught before anything ran or anyone was asked.
          state.toolCalls++;
          await insertStep(db, { ...step, result: null, error: prepared.error, durationMs: Date.now() - began });
          results.push(reply({ error: prepared.error }));
        } else if (prepared.tool.needsApproval) {
          if (held) {
            const error = "Only one change can wait for approval at a time. Ask again after this one is decided.";
            await insertStep(db, { ...step, result: null, error, durationMs: 0 });
            results.push(reply({ error }));
          } else {
            state.toolCalls++;
            held = { stepPosition: step.position, callIndex: i, results: [], pausedAt: Date.now() };
            await insertStep(db, { ...step, result: null, error: null, approval: "pending", durationMs: 0 });
            results.push(null);
          }
        } else {
          state.toolCalls++;
          const outcome = await runPrepared(context, prepared);
          await insertStep(db, {
            ...step,
            result: outcome.error ? null : withoutText(outcome.output),
            error: outcome.error ?? null,
            durationMs: Date.now() - began,
          });
          results.push(reply(outcome.output));
        }
      }

      if (held) {
        // Stop here and wait. Nothing was changed; the person decides with the run in front of them.
        state.held = { ...held, results };
        state.sources = context.sources.chunkIds();
        const paused = await pauseRun(db, runId, state);
        logger.info({ runId, agentId: agent.id, tool: calls[held.callIndex]!.name }, "Agent run waiting for approval");
        recordAgentRun("awaiting_approval", paused.documentId ? "trigger" : "person");
        return paused;
      }
      state.turns.push({ role: "tool", results: results as ToolResult[] });
    }
  } catch (err) {
    failure = err;
  }

  const status = signal.aborted ? "interrupted" : failure || !answer ? "failed" : "completed";
  const error = status === "failed" ? errorCode(failure, timeout.aborted) : null;
  const cited = citedNumbers(answer, context.sources.size).map((number) => ({ number, chunkId: context.sources.chunkId(number)! }));
  const finished = await finishRun(db, runId, { status, output: answer || null, error, ...state.usage }, status === "completed" ? cited : []);
  recordAgentRun(status, finished.documentId ? "trigger" : "person");

  // Sizes only: tasks and answers can be confidential (as in chat).
  logger.info(
    { runId, agentId: agent.id, status, steps: state.position, toolCalls: state.toolCalls, cited: cited.length, ...state.usage },
    "Agent run finished",
  );
  if (failure && status === "failed" && !(failure instanceof ChatModelError) && !timeout.aborted) {
    // Not the model and not the clock: a bug or the database. Saved as failed, then raised.
    throw failure;
  }
  if (failure instanceof ChatModelError) logger.warn({ err: failure, runId }, "Agent model failed");
  return finished;
}

// Applies a decision to the held action: runs it (checked again first: permissions and the
// agent's tools may have changed while it waited) or tells the model it was declined.
async function settleHeld(
  db: AgentDeps["db"],
  runId: string,
  context: ToolContext,
  agent: Agent,
  state: RunState,
  decision: Decision,
  userId: string,
) {
  const held = state.held!;
  const last = state.turns.at(-1);
  const call = last?.role === "model" ? callsIn(last.parts)[held.callIndex] : undefined;
  if (!call) throw new Error("Paused run has no held call");

  const began = Date.now();
  let outcome: { output: Record<string, unknown>; error?: string };
  if (decision.approved) {
    const prepared = await prepareCall(context, agent.tools, call.name, call.args);
    outcome = "error" in prepared ? { output: { error: prepared.error }, error: prepared.error } : await runPrepared(context, prepared);
  } else {
    const message = `The person running this agent declined this action${decision.reason ? `: ${decision.reason}` : "."}`;
    outcome = { output: { error: message }, error: "REJECTED" };
  }
  await db.transaction(async (tx) => {
    await decideStep(tx, {
      runId,
      position: held.stepPosition,
      approval: decision.approved ? "approved" : "rejected",
      decidedBy: userId,
      result: outcome.error ? null : withoutText(outcome.output),
      error: outcome.error ?? null,
      durationMs: Date.now() - began,
    });
    // The decision, not what the action did: a saved note is its own document.uploaded.
    await recordAudit(tx, {
      organizationId: agent.organizationId,
      actorId: userId,
      action: decision.approved ? "agent.action_approved" : "agent.action_declined",
      target: { type: "agent", id: agent.id },
      metadata: { runId, tool: call.name },
    });
  });

  const results = held.results.map((r) => r ?? { ...(call.id ? { id: call.id } : {}), name: call.name, output: outcome.output });
  state.turns.push({ role: "tool", results: results as ToolResult[] });
  delete state.held;
}

const callsIn = (parts: ModelPart[]) => parts.flatMap((p) => (p.type === "call" ? [p] : []));

// The trace keeps which passages were seen (source numbers, documents, pages), not their
// text: deleting a document must remove its text everywhere (see citations), and the
// citations already show, to whoever may still see it, the passages the answer used.
export function withoutText(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutText);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "text").map(([key, v]) => [key, withoutText(v)]));
  }
  return value;
}

function errorCode(failure: unknown, timedOut: boolean): string {
  if (timedOut) return "AGENT_TIMEOUT";
  if (failure instanceof ChatModelError) return failure.reason === "rate_limited" ? "AI_BUSY" : "AI_PROVIDER_ERROR";
  if (!failure) return "NO_ANSWER"; // the model ended with no text
  return "INTERNAL_ERROR";
}
