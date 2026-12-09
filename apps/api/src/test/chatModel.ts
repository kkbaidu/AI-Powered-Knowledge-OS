import type { ChatEvent, ChatModel, ChatRequest } from "../ai/chat.js";

// Streams a scripted answer, one piece at a time, and records what it was asked.
// `failAfter` throws after that many pieces; `holdAfter` waits there until aborted.
export function createFakeChat(script: string[] = ["Refunds take five days [1]."], options: { failAfter?: number; holdAfter?: number } = {}) {
  const requests: ChatRequest[] = [];
  const signals: AbortSignal[] = [];
  return {
    model: "fake-chat",
    requests,
    signals,
    script,
    async *stream(request: ChatRequest, signal: AbortSignal): AsyncIterable<ChatEvent> {
      requests.push(request);
      signals.push(signal);
      for (const [i, text] of script.entries()) {
        if (i === options.failAfter) throw new Error("model crashed");
        if (i === options.holdAfter) {
          await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        }
        yield { type: "text", text };
      }
      yield { type: "usage", inputTokens: 100, outputTokens: script.length };
    },
  } satisfies ChatModel & Record<string, unknown>;
}
