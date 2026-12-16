import type { ChatEvent, ChatModel, ChatRequest } from "../ai/chat.js";

type Verdict = "supported" | "unsupported" | "no_claim";

// Streams a scripted answer, one piece at a time, and records what it was asked.
// `failAfter` throws after that many pieces; `holdAfter` waits there until aborted.
// A grounding check (a request with a response schema) gets `verdicts` instead, one per
// sentence: every sentence supported unless told otherwise, or a failure with "fail".
export function createFakeChat(
  script: string[] = ["Refunds take five days [1]."],
  options: { failAfter?: number; holdAfter?: number; verdicts?: Verdict[] | "fail" } = {},
) {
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
      if (request.responseSchema) {
        if (options.verdicts === "fail") throw new Error("check crashed");
        const count = (request.messages.at(-1)!.text.match(/<sentence n=/g) ?? []).length;
        const sentences = Array.from({ length: count }, (_, i) => ({ n: i + 1, verdict: options.verdicts?.[i] ?? "supported" }));
        yield { type: "text", text: JSON.stringify({ sentences }) };
        yield { type: "usage", inputTokens: 50, outputTokens: 10 };
        return;
      }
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
