import type { AgentModel, AgentTurn } from "../ai/agentModel.js";
import { ChatModelError } from "../ai/geminiChat.js";
import { citedNumbers } from "../chat/prompt.js";
import { logger } from "../logger.js";
import type { SearchDeps } from "../search/search.service.js";
import type { WorkspaceViewer } from "../workspaces/workspaces.repository.js";
import { finishRun, insertRun, insertStep, type Agent, type AgentRun } from "./agents.repository.js";
import { agentSystemPrompt } from "./prompt.js";
import { callTool, SourceRegistry, TOOLS, type ToolContext } from "./tools.js";

export interface AgentDeps extends SearchDeps {
  agentModel: AgentModel;
}

// Hard limits. A model can loop (search, search again, search again...) and every step
// costs money and time, so the loop, not the model, decides when it ends.
export interface AgentLimits {
  modelCalls: number; // the last one may not call tools, so the run always ends with an answer
  toolCalls: number;
  timeMs: number;
}
export const DEFAULT_LIMITS: AgentLimits = { modelCalls: 6, toolCalls: 10, timeMs: 90_000 };

// The agent loop, by hand: ask the model; if it asks for tools, run them and give it the
// results; repeat until it answers or a limit is reached. Every step is saved as it happens.
export async function runAgent(
  deps: AgentDeps,
  viewer: WorkspaceViewer,
  agent: Agent,
  input: string,
  signal: AbortSignal,
  limits: AgentLimits = DEFAULT_LIMITS,
): Promise<AgentRun> {
  const { db, agentModel } = deps;
  const run = await insertRun(db, {
    agentId: agent.id,
    organizationId: viewer.organizationId,
    userId: viewer.userId,
    input,
    model: agentModel.model,
  });

  // With the runner's permissions, never the author's: an agent shared by an admin cannot
  // show a member anything the member could not open.
  const context: ToolContext = {
    deps,
    scope: { viewer, ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}) },
    sources: new SourceRegistry(),
  };
  const tools = agent.tools.filter((name) => Object.hasOwn(TOOLS, name)).map((name) => TOOLS[name as keyof typeof TOOLS].declaration);
  const system = agentSystemPrompt(agent.instructions, limits);
  const timeout = AbortSignal.timeout(limits.timeMs);
  const deadline = AbortSignal.any([signal, timeout]);

  const turns: AgentTurn[] = [{ role: "user", text: input }];
  const usage = { inputTokens: 0, outputTokens: 0 };
  let position = 0;
  let toolCalls = 0;
  let answer = "";
  let failure: unknown;

  try {
    for (let call = 1; ; call++) {
      const allowTools = call < limits.modelCalls && toolCalls < limits.toolCalls;
      const started = Date.now();
      const response = await agentModel.generate({ system, turns, tools, allowTools }, deadline);
      usage.inputTokens += response.usage.inputTokens;
      usage.outputTokens += response.usage.outputTokens;

      const text = response.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
      // A model told it may not call tools sometimes still tries; those calls are ignored.
      const calls = allowTools ? response.parts.flatMap((p) => (p.type === "call" ? [p] : [])) : [];
      await insertStep(db, { runId: run.id, position: position++, kind: "model", text: text || null, durationMs: Date.now() - started });
      turns.push({ role: "model", parts: response.parts });

      if (calls.length === 0) {
        answer = text.trim();
        break;
      }

      const results: Extract<AgentTurn, { role: "tool" }>["results"] = [];
      // One at a time: they are quick reads, and the trace stays in the order they ran.
      for (const c of calls) {
        deadline.throwIfAborted();
        const began = Date.now();
        const outcome =
          toolCalls < limits.toolCalls
            ? await callTool(context, agent.tools, c.name, c.args)
            : { output: { error: "Tool call limit reached. Answer with what you have." }, error: "TOOL_LIMIT" };
        if (outcome.error !== "TOOL_LIMIT") toolCalls++;
        await insertStep(db, {
          runId: run.id,
          position: position++,
          kind: "tool",
          tool: c.name,
          args: c.args,
          result: outcome.error ? null : withoutText(outcome.output),
          error: outcome.error ?? null,
          durationMs: Date.now() - began,
        });
        results.push({ ...(c.id ? { id: c.id } : {}), name: c.name, output: outcome.output });
      }
      turns.push({ role: "tool", results });
    }
  } catch (err) {
    failure = err;
  }

  const status = signal.aborted ? "interrupted" : failure || !answer ? "failed" : "completed";
  const error = status === "failed" ? errorCode(failure, timeout.aborted) : null;
  const cited = citedNumbers(answer, context.sources.size).map((number) => ({ number, chunkId: context.sources.chunkId(number)! }));
  const finished = await finishRun(db, run.id, { status, output: answer || null, error, ...usage }, status === "completed" ? cited : []);

  // Sizes only: tasks and answers can be confidential (as in chat).
  logger.info({ runId: run.id, agentId: agent.id, status, steps: position, toolCalls, cited: cited.length, ...usage }, "Agent run finished");
  if (failure && status === "failed" && !(failure instanceof ChatModelError) && !timeout.aborted) {
    // Not the model and not the clock: a bug or the database. Saved as failed, then raised.
    throw failure;
  }
  if (failure instanceof ChatModelError) logger.warn({ err: failure, runId: run.id }, "Agent model failed");
  return finished;
}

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
