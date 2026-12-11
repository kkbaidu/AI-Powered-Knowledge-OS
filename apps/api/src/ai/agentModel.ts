// What the agent loop needs from a model that can call tools. Gemini is one implementation;
// tests use a scripted fake. Not streamed: each step is short, and the loop needs the whole
// turn (every tool call in it) before it can act.
export interface AgentModel {
  readonly model: string;
  generate(request: AgentRequest, signal: AbortSignal): Promise<AgentResponse>;
}

// A tool as the model sees it: a name, when to use it, and its arguments as JSON Schema.
export interface ToolDeclaration {
  name: string;
  description: string;
  parameters: { type: "object"; properties: Record<string, unknown>; required?: string[] };
}

// `signature` is opaque data some providers attach to a part (Gemini's thought signature)
// and refuse the next request without. It goes back exactly as it came.
export type ModelPart =
  | { type: "text"; text: string; signature?: string }
  | { type: "call"; id?: string; name: string; args: Record<string, unknown>; signature?: string };

export type AgentTurn =
  | { role: "user"; text: string }
  | { role: "model"; parts: ModelPart[] } // as the model wrote it, unchanged
  | { role: "tool"; results: { id?: string; name: string; output: Record<string, unknown> }[] };

export interface AgentRequest {
  system: string;
  turns: AgentTurn[];
  tools: ToolDeclaration[];
  // false: the model must answer now, with no more tool calls (the step budget is spent).
  allowTools: boolean;
}

export interface AgentResponse {
  parts: ModelPart[];
  usage: { inputTokens: number; outputTokens: number };
}
