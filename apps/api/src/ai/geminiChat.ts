import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { ChatEvent, ChatModel, ChatRequest } from "./chat.js";

export const GEMINI_CHAT_MODEL = "gemini-3.5-flash-lite";
export const API_URL = "https://generativelanguage.googleapis.com/v1beta";

export class ChatModelError extends Error {
  constructor(readonly reason: "unavailable" | "rate_limited" | "blocked" | "incomplete" | "bad_response", detail: string) {
    super(`Gemini chat failed (${reason}): ${detail.slice(0, 200)}`);
    this.name = "ChatModelError";
  }
}

const streamEvent = z.object({
  error: z.object({ code: z.number().optional(), message: z.string().optional() }).optional(), // it gave up part way
  candidates: z
    .array(
      z.object({
        content: z.object({ parts: z.array(z.object({ text: z.string().optional(), thought: z.boolean().optional() })) }).optional(),
        finishReason: z.string().optional(),
      }),
    )
    .optional(),
  promptFeedback: z.object({ blockReason: z.string().optional() }).optional(),
  usageMetadata: z
    .object({ promptTokenCount: z.number().optional(), candidatesTokenCount: z.number().optional(), thoughtsTokenCount: z.number().optional() })
    .optional(),
});

interface Options {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxOutputTokens?: number;
  retryDelayMs?: number;
}

export function createGeminiChat({
  apiKey,
  baseUrl = API_URL,
  timeoutMs = 60_000,
  maxOutputTokens = 2_048,
  retryDelayMs = 1_000,
}: Options): ChatModel {
  return {
    model: GEMINI_CHAT_MODEL,
    async *stream({ system, messages, responseSchema, thorough }: ChatRequest, signal: AbortSignal): AsyncIterable<ChatEvent> {
      const body = JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: messages.map((m) => ({ role: m.role, parts: [{ text: m.text }] })),
        // Minimal thinking by default: answers start sooner, and thinking is billed as output.
        // It counts towards the limit too, so a thorough answer gets room for both.
        generationConfig: {
          maxOutputTokens: thorough ? maxOutputTokens * 2 : maxOutputTokens,
          thinkingConfig: { thinkingLevel: thorough ? "LOW" : "MINIMAL" },
          ...(responseSchema ? { responseMimeType: "application/json", responseSchema } : {}),
        },
      });
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
      const send = () =>
        fetch(`${baseUrl}/models/${GEMINI_CHAT_MODEL}:streamGenerateContent?alt=sse`, {
          method: "POST",
          // In a header, not the documented ?key=: URLs end up in logs.
          headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
          body,
          signal: deadline,
        });

      let res = await send();
      // Overloaded or rate limited: try once more. Safe only here, before any text has been
      // passed on; a retry after that would repeat the start of the answer.
      if (res.status === 429 || res.status === 503) {
        await res.body?.cancel();
        await sleep(retryDelayMs, undefined, { signal: deadline });
        res = await send();
      }
      if (!res.ok || !res.body) {
        const reason = res.status === 429 || res.status === 503 ? "rate_limited" : "unavailable";
        throw new ChatModelError(reason, `${res.status} ${await res.text()}`);
      }

      let usage: ChatEvent | undefined;
      let finishReason: string | undefined;
      for await (const data of serverSentEvents(res.body)) {
        let event;
        try {
          event = streamEvent.parse(JSON.parse(data));
        } catch (err) {
          throw new ChatModelError("bad_response", String(err));
        }
        if (event.error) {
          const { code, message = "" } = event.error;
          throw new ChatModelError(code === 429 || code === 503 ? "rate_limited" : "unavailable", `${code} ${message}`);
        }
        if (event.promptFeedback?.blockReason) throw new ChatModelError("blocked", event.promptFeedback.blockReason);
        const text = (event.candidates?.[0]?.content?.parts ?? [])
          .filter((part) => !part.thought) // the model's private reasoning, not the answer
          .map((part) => part.text ?? "")
          .join("");
        if (text) yield { type: "text", text };
        finishReason = event.candidates?.[0]?.finishReason ?? finishReason;
        if (event.usageMetadata) {
          const u = event.usageMetadata;
          usage = {
            type: "usage",
            inputTokens: u.promptTokenCount ?? 0,
            outputTokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
          };
        }
      }
      // Only STOP means the answer is whole. Without this check a dropped connection, the
      // output limit or a safety filter would leave half an answer saved as complete.
      if (!finishReason) throw new ChatModelError("incomplete", "the stream ended without a finish reason");
      if (finishReason !== "STOP") {
        throw new ChatModelError(finishReason === "MAX_TOKENS" ? "incomplete" : "blocked", finishReason);
      }
      if (usage) yield usage; // the last event has the totals
    },
  };
}

// Reads `data:` lines of a server-sent event stream. One event per blank-line-separated block.
async function* serverSentEvents(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const bytes of body) {
    // On the whole buffer, not the new bytes: a \r\n can arrive half in one read, half in the next.
    buffer = (buffer + decoder.decode(bytes, { stream: true })).replace(/\r\n/g, "\n");
    let end: number;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = block
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data) yield data;
    }
  }
}
