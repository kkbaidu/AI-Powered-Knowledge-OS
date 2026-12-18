// What the app needs from a text model. Gemini is one implementation; tests use a fake.
export interface ChatModel {
  readonly model: string;
  // Yields the answer as it is written. Stops when `signal` aborts.
  stream(request: ChatRequest, signal: AbortSignal): AsyncIterable<ChatEvent>;
}

export interface ChatRequest {
  system: string;
  messages: { role: "user" | "model"; text: string }[]; // oldest first, ending with the user
  // Let the model think briefly first: slower and dearer, for work such as reading a table.
  thorough?: boolean;
  // When set, the reply is JSON matching this schema (Gemini's OpenAPI subset), not prose.
  responseSchema?: Record<string, unknown>;
}

export type ChatEvent =
  | { type: "text"; text: string }
  | { type: "usage"; inputTokens: number; outputTokens: number };
