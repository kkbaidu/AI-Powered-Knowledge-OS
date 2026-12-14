import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { context, metrics, propagation, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { MeterProvider, MetricReader, type HistogramMetricData } from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import type { ChatEvent, ChatModel } from "../ai/chat.js";
import type { AgentModel } from "../ai/agentModel.js";

// What the SDK would set up (instrumentation.ts), in memory. It must be in place before the
// telemetry module loads: a meter taken earlier stays a no-op for good, which is also why
// the real SDK is loaded with --import, ahead of the app.
const spans = new InMemorySpanExporter();
const tracerProvider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spans })] });
class TestReader extends MetricReader {
  protected onForceFlush = async () => undefined;
  protected onShutdown = async () => undefined;
}
const reader = new TestReader();

let telemetry: typeof import("./index.js");
let models: typeof import("./models.js");

beforeAll(async () => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(tracerProvider);
  metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));
  telemetry = await import("./index.js");
  models = await import("./models.js");
});
afterEach(() => spans.reset());

// Spans are handed to the exporter asynchronously; flush before looking.
async function named(name: string) {
  await tracerProvider.forceFlush();
  return spans.getFinishedSpans().find((s) => s.name === name);
}

async function histogram(name: string) {
  const { resourceMetrics } = await reader.collect();
  const metric = resourceMetrics.scopeMetrics.flatMap((s) => s.metrics).find((m) => m.descriptor.name === name);
  return metric as HistogramMetricData | undefined;
}

describe("a trace across the queue", () => {
  it("continues in the job, as a child of the span that added it", async () => {
    let carrier: Record<string, string> = {};
    await telemetry.withSpan("upload", {}, async () => {
      carrier = telemetry.traceCarrier(); // what goes into the job's data
    });
    expect(carrier.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

    // Later, in the worker, from nothing but the job's data.
    await telemetry.continueTrace(carrier, "process document-processing", { "messaging.system": "bullmq" }, async () => undefined);

    const upload = (await named("upload"))!;
    const job = (await named("process document-processing"))!;
    expect(job.spanContext().traceId).toBe(upload.spanContext().traceId);
    expect(job.parentSpanContext?.spanId).toBe(upload.spanContext().spanId);
    expect(job.kind).toBe(SpanKind.CONSUMER);
  });

  it("starts a trace of its own for a job added outside any trace (an old job, a script)", async () => {
    await telemetry.continueTrace(undefined, "process agent-runs", {}, async () => undefined);
    const job = (await named("process agent-runs"))!;
    expect(job.parentSpanContext).toBeUndefined();
  });

  it("records a failure on the span and still throws it", async () => {
    await expect(telemetry.withSpan("broken", {}, async () => Promise.reject(new Error("disk full")))).rejects.toThrow("disk full");
    expect((await named("broken"))!.status).toMatchObject({ code: SpanStatusCode.ERROR, message: "disk full" });
  });
});

describe("model calls", () => {
  const fakeChat = (events: ChatEvent[], failAfter?: Error): ChatModel => ({
    model: "test-model",
    async *stream() {
      for (const e of events) yield e;
      if (failAfter) throw failAfter;
    },
  });
  const drain = async (stream: AsyncIterable<ChatEvent>) => {
    for await (const e of stream) void e;
  };

  it("measures a chat answer: tokens on the span and in the metric, never the text", async () => {
    const chat = models.measuredChatModel(
      fakeChat([
        { type: "text", text: "Refunds take " },
        { type: "text", text: "five days." },
        { type: "usage", inputTokens: 1200, outputTokens: 40 },
      ]),
    );
    await drain(chat.stream({ system: "secret instructions", messages: [{ role: "user", text: "my question" }] }, new AbortController().signal));

    const span = (await named("chat test-model"))!;
    expect(span.kind).toBe(SpanKind.CLIENT);
    expect(span.attributes).toMatchObject({ "gen_ai.operation.name": "chat", "gen_ai.usage.input_tokens": 1200, "gen_ai.usage.output_tokens": 40 });
    expect(span.attributes["atlas.chat.time_to_first_text_ms"]).toEqual(expect.any(Number));
    expect(JSON.stringify(span.attributes)).not.toMatch(/Refunds|secret|my question/);

    const tokens = await histogram("gen_ai.client.token.usage");
    const input = tokens!.dataPoints.find((p) => p.attributes["gen_ai.token.type"] === "input" && p.attributes["gen_ai.operation.name"] === "chat");
    expect(input!.value.sum).toBeGreaterThanOrEqual(1200);
  });

  it("ends the span and closes the model's stream when the person stops early", async () => {
    let closed = false;
    const inner: ChatModel = {
      model: "test-model",
      async *stream() {
        try {
          yield { type: "text", text: "one" };
          yield { type: "text", text: "two" };
        } finally {
          closed = true;
        }
      },
    };
    for await (const e of models.measuredChatModel(inner).stream({ system: "", messages: [] }, new AbortController().signal)) {
      void e;
      break; // Stop
    }
    expect(closed).toBe(true);
    expect((await named("chat test-model"))!.attributes["atlas.chat.stopped"]).toBe(true);
  });

  it("marks a failed answer with the kind of error, and passes the error on", async () => {
    const failure = Object.assign(new Error("429 Too Many Requests"), { reason: "rate_limited" });
    const chat = models.measuredChatModel(fakeChat([{ type: "text", text: "Hal" }], failure));
    await expect(drain(chat.stream({ system: "", messages: [] }, new AbortController().signal))).rejects.toThrow("429");
    const span = (await named("chat test-model"))!;
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.attributes["error.type"]).toBe("rate_limited");
  });

  it("puts the model's HTTP call inside the chat span", async () => {
    const inner: ChatModel = {
      model: "test-model",
      async *stream() {
        // Stands in for fetch: what the undici instrumentation would see as the active span.
        await telemetry.withSpan("POST", {}, async () => undefined);
        yield { type: "text", text: "hi" };
      },
    };
    await drain(models.measuredChatModel(inner).stream({ system: "", messages: [] }, new AbortController().signal));
    expect((await named("POST"))!.parentSpanContext?.spanId).toBe((await named("chat test-model"))!.spanContext().spanId);
  });

  it("measures an agent step: tokens and how many tools it called", async () => {
    const agent: AgentModel = {
      model: "test-model",
      generate: async () => ({
        parts: [
          { type: "call", name: "search_documents", args: { query: "x" } },
          { type: "call", name: "read_document", args: {} },
        ],
        usage: { inputTokens: 300, outputTokens: 20 },
      }),
    };
    await models.measuredAgentModel(agent).generate({ system: "", turns: [{ role: "user", text: "task" }], tools: [], allowTools: true }, new AbortController().signal);
    expect((await named("agent test-model"))!.attributes).toMatchObject({ "gen_ai.usage.input_tokens": 300, "atlas.agent.tool_calls": 2, "atlas.agent.turns": 1 });
  });
});
