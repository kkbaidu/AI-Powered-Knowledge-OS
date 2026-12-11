import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { AgentModel, AgentRequest, AgentResponse, AgentTurn, ModelPart } from "./agentModel.js";
import { API_URL, ChatModelError, GEMINI_CHAT_MODEL } from "./geminiChat.js";

const response = z.object({
  candidates: z
    .array(
      z.object({
        content: z
          .object({
            parts: z
              .array(
                z.object({
                  text: z.string().optional(),
                  thought: z.boolean().optional(),
                  thoughtSignature: z.string().optional(),
                  functionCall: z
                    .object({ id: z.string().optional(), name: z.string(), args: z.record(z.string(), z.unknown()).optional() })
                    .optional(),
                }),
              )
              .optional(),
          })
          .optional(),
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

// Gemini function calling over plain REST. The loop itself is in agents/runAgent.ts; this
// only translates one step to Google's format and back.
export function createGeminiAgent({
  apiKey,
  baseUrl = API_URL,
  timeoutMs = 30_000,
  maxOutputTokens = 2_048,
  retryDelayMs = 1_000,
}: Options): AgentModel {
  return {
    model: GEMINI_CHAT_MODEL,
    async generate(request: AgentRequest, signal: AbortSignal): Promise<AgentResponse> {
      const body = JSON.stringify(toGeminiRequest(request, maxOutputTokens));
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
      const send = () =>
        fetch(`${baseUrl}/models/${GEMINI_CHAT_MODEL}:generateContent`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
          body,
          signal: deadline,
        });

      let res = await send();
      // Nothing has been acted on yet, so asking again is safe.
      if (res.status === 429 || res.status === 503) {
        await res.body?.cancel();
        await sleep(retryDelayMs, undefined, { signal: deadline });
        res = await send();
      }
      if (!res.ok) {
        const reason = res.status === 429 || res.status === 503 ? "rate_limited" : "unavailable";
        throw new ChatModelError(reason, `${res.status} ${await res.text()}`);
      }

      let parsed;
      try {
        parsed = response.parse(await res.json());
      } catch (err) {
        throw new ChatModelError("bad_response", String(err));
      }
      if (parsed.promptFeedback?.blockReason) throw new ChatModelError("blocked", parsed.promptFeedback.blockReason);
      const candidate = parsed.candidates?.[0];
      const finish = candidate?.finishReason;
      if (finish !== "STOP") {
        // MALFORMED_FUNCTION_CALL: the model wrote a call that does not fit the schema.
        const reason = finish === "MAX_TOKENS" ? "incomplete" : finish?.includes("FUNCTION_CALL") || !finish ? "bad_response" : "blocked";
        throw new ChatModelError(reason, finish ?? "no finish reason");
      }

      const parts: ModelPart[] = [];
      for (const part of candidate?.content?.parts ?? []) {
        const signature = part.thoughtSignature ? { signature: part.thoughtSignature } : {};
        if (part.functionCall) {
          const { id, name, args } = part.functionCall;
          parts.push({ type: "call", ...(id ? { id } : {}), name, args: args ?? {}, ...signature });
        } else if (part.text !== undefined && !part.thought) {
          parts.push({ type: "text", text: part.text, ...signature });
        }
      }
      const u = parsed.usageMetadata;
      return {
        parts,
        usage: { inputTokens: u?.promptTokenCount ?? 0, outputTokens: (u?.candidatesTokenCount ?? 0) + (u?.thoughtsTokenCount ?? 0) },
      };
    },
  };
}

export function toGeminiRequest({ system, turns, tools, allowTools }: AgentRequest, maxOutputTokens: number) {
  return {
    systemInstruction: { parts: [{ text: system }] },
    contents: turns.map(toContent),
    tools: [{ functionDeclarations: tools }],
    // NONE still lets the model read the earlier calls; it just cannot make new ones.
    toolConfig: { functionCallingConfig: { mode: allowTools ? "AUTO" : "NONE" } },
    generationConfig: { maxOutputTokens, thinkingConfig: { thinkingLevel: "MINIMAL" } },
  };
}

function toContent(turn: AgentTurn) {
  switch (turn.role) {
    case "user":
      return { role: "user", parts: [{ text: turn.text }] };
    // Sent back part for part, signatures included: Gemini 3 rejects a function call whose
    // thought signature is missing (a 400), even at the minimal thinking level.
    case "model":
      return {
        role: "model",
        parts: turn.parts.map((p) => {
          const signature = p.signature ? { thoughtSignature: p.signature } : {};
          return p.type === "text"
            ? { text: p.text, ...signature }
            : { functionCall: { ...(p.id ? { id: p.id } : {}), name: p.name, args: p.args }, ...signature };
        }),
      };
    // All results of one step in one turn, in the order of the calls; the id ties each
    // result to its call. Gemini has no "tool" role: results come from the user side.
    case "tool":
      return {
        role: "user",
        parts: turn.results.map((r) => ({ functionResponse: { ...(r.id ? { id: r.id } : {}), name: r.name, response: r.output } })),
      };
  }
}
