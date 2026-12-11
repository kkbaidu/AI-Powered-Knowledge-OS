import type { AgentModel, AgentRequest, AgentResponse, ModelPart } from "../ai/agentModel.js";

type Step = ModelPart[] | ((request: AgentRequest) => ModelPart[]) | Error;

// Plays a script, one model step per call, and records every request. When the script runs
// out it repeats its last step, so "always calls a tool" is a one-step script.
export function createFakeAgent(script: Step[]) {
  const requests: AgentRequest[] = [];
  return {
    model: "fake-agent",
    requests,
    async generate(request: AgentRequest, signal: AbortSignal): Promise<AgentResponse> {
      signal.throwIfAborted();
      // A copy: the loop keeps appending to the same turns array.
      requests.push({ ...request, turns: [...request.turns] });
      const step = script[Math.min(requests.length, script.length) - 1]!;
      if (step instanceof Error) throw step;
      const parts = typeof step === "function" ? step(request) : step;
      return { parts, usage: { inputTokens: 100, outputTokens: 10 } };
    },
  } satisfies AgentModel & Record<string, unknown>;
}

export const say = (text: string): ModelPart[] => [{ type: "text", text }];
export const callTool = (name: string, args: Record<string, unknown>, id = `call-${name}`): ModelPart[] => [
  { type: "call", id, name, args, signature: "sig" },
];
