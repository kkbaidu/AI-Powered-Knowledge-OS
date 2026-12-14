// Model calls, measured at the interfaces the app already depends on (ADR-023). Wrapping
// here, not inside each Gemini client, keeps one place for it and leaves the clients and
// the test fakes alone. Prompts and answers never go on a span: they are documents' and
// people's text. Only sizes, tokens, timings and the error kind do.
import { context, SpanKind, SpanStatusCode, trace, type Span } from "@opentelemetry/api";
import type { AgentModel } from "../ai/agentModel.js";
import type { ChatModel } from "../ai/chat.js";
import type { EmbeddingProvider } from "../ai/embeddings.js";
import { recordModelCall, tracer, withSpan, type ModelOperation } from "./index.js";

const errorType = (err: unknown) => (err as { reason?: string }).reason ?? (err as Error).name ?? "error";

// The convention's span name is "{operation} {model}", e.g. "chat gemini-3-flash-preview".
async function measured<T>(
  operation: ModelOperation,
  model: string,
  fn: (span: Span) => Promise<{ value: T; usage?: { inputTokens: number; outputTokens: number } }>,
): Promise<T> {
  const attrs = { "gen_ai.operation.name": operation, "gen_ai.request.model": model, "gen_ai.provider.name": "gcp.gemini" };
  return withSpan(
    `${operation} ${model}`,
    attrs,
    async (span) => {
      const started = performance.now();
      try {
        const { value, usage } = await fn(span);
        recordModelCall(operation, model, (performance.now() - started) / 1000, usage);
        if (usage) span.setAttributes({ "gen_ai.usage.input_tokens": usage.inputTokens, "gen_ai.usage.output_tokens": usage.outputTokens });
        return value;
      } catch (err) {
        recordModelCall(operation, model, (performance.now() - started) / 1000, undefined, errorType(err));
        span.setAttribute("error.type", errorType(err));
        throw err;
      }
    },
    SpanKind.CLIENT,
  );
}

export function measuredAgentModel(inner: AgentModel): AgentModel {
  return {
    model: inner.model,
    generate: (request, signal) =>
      measured("agent", inner.model, async (span) => {
        span.setAttribute("atlas.agent.turns", request.turns.length);
        const response = await inner.generate(request, signal);
        span.setAttribute("atlas.agent.tool_calls", response.parts.filter((p) => p.type === "call").length);
        return { value: response, usage: response.usage };
      }),
  };
}

// A stream is measured from the request to its last event. The span stays open across the
// whole answer, and each step of the stream runs inside it, so the HTTP call to Gemini is
// its child: an async generator runs in the context of whoever asks for the next event.
export function measuredChatModel(inner: ChatModel): ChatModel {
  return {
    model: inner.model,
    stream(request, signal) {
      return (async function* () {
        const attrs = { "gen_ai.operation.name": "chat", "gen_ai.request.model": inner.model, "gen_ai.provider.name": "gcp.gemini" };
        const span = tracer.startSpan(`chat ${inner.model}`, { kind: SpanKind.CLIENT, attributes: attrs });
        const ctx = trace.setSpan(context.active(), span);
        const started = performance.now();
        const iterator = context.with(ctx, () => inner.stream(request, signal)[Symbol.asyncIterator]());
        let usage: { inputTokens: number; outputTokens: number } | undefined;
        let error: string | undefined;
        let ended = false;
        let sawText = false;
        try {
          for (;;) {
            const next = await context.with(ctx, () => iterator.next());
            if (next.done) break;
            const event = next.value;
            if (event.type === "text" && !sawText) {
              sawText = true; // how long the person waited for the first words
              span.setAttribute("atlas.chat.time_to_first_text_ms", Math.round(performance.now() - started));
            }
            if (event.type === "usage") usage = { inputTokens: event.inputTokens, outputTokens: event.outputTokens };
            yield event;
          }
          ended = true;
        } catch (err) {
          ended = true;
          error = errorType(err);
          span.recordException(err as Error);
          span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
          throw err;
        } finally {
          // Stopped early (the person pressed Stop, or the client went away): close the
          // model's stream too, as a for-await loop would have.
          if (!ended) await iterator.return?.().catch(() => undefined);
          recordModelCall("chat", inner.model, (performance.now() - started) / 1000, usage, error);
          if (usage) span.setAttributes({ "gen_ai.usage.input_tokens": usage.inputTokens, "gen_ai.usage.output_tokens": usage.outputTokens });
          if (error) span.setAttribute("error.type", error);
          if (!ended) span.setAttribute("atlas.chat.stopped", true);
          span.end();
        }
      })();
    },
  };
}

export function measuredEmbeddings(inner: EmbeddingProvider): EmbeddingProvider {
  const call = <T>(texts: number, fn: () => Promise<T>) =>
    measured("embeddings", inner.model, async (span) => {
      span.setAttribute("atlas.embeddings.inputs", texts);
      return { value: await fn() };
    });
  return {
    model: inner.model,
    embedDocuments: (items) => call(items.length, () => inner.embedDocuments(items)),
    embedQuery: (question) => call(1, () => inner.embedQuery(question)),
  };
}
