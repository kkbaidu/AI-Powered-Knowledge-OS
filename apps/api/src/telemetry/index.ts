// What the app records itself, beyond what the instrumentations see (ADR-023). Uses only
// @opentelemetry/api: without the SDK (tests, telemetry off) every call here is a no-op.
import {
  context,
  metrics,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Span,
} from "@opentelemetry/api";

export const tracer = trace.getTracer("atlas");
const meter = metrics.getMeter("atlas");

// Names and attributes follow the OpenTelemetry conventions where one exists (gen_ai.*),
// so dashboards built for them work; the rest are Atlas's own (atlas.*). Durations are in
// seconds, as the conventions ask.
const tokenUsage = meter.createHistogram("gen_ai.client.token.usage", {
  description: "Tokens per model call, by direction (input or output)",
  unit: "{token}",
  advice: { explicitBucketBoundaries: [16, 64, 256, 1024, 4096, 16384, 65536, 262144] },
});
const modelDuration = meter.createHistogram("gen_ai.client.operation.duration", {
  description: "How long each model call took",
  unit: "s",
  advice: { explicitBucketBoundaries: [0.05, 0.1, 0.25, 0.5, 1, 2, 4, 8, 16, 32, 64] },
});
const searchDuration = meter.createHistogram("atlas.search.duration", {
  description: "Hybrid search, from query to ranked passages",
  unit: "s",
  advice: { explicitBucketBoundaries: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5] },
});
const documentDuration = meter.createHistogram("atlas.document.processing.duration", {
  description: "One attempt at processing a document: extract, chunk, embed, store",
  unit: "s",
  advice: { explicitBucketBoundaries: [0.5, 1, 2.5, 5, 10, 30, 60, 120, 300] },
});
const agentRuns = meter.createCounter("atlas.agent.runs", {
  description: "Agent runs that ended or paused, by how and how they were started",
  unit: "{run}",
});

export type ModelOperation = "chat" | "agent" | "embeddings";

// One model call: how long, and (when the model says) how many tokens each way.
export function recordModelCall(
  operation: ModelOperation,
  model: string,
  seconds: number,
  usage?: { inputTokens: number; outputTokens: number },
  error?: string,
) {
  const attrs: Attributes = { "gen_ai.operation.name": operation, "gen_ai.request.model": model, "gen_ai.provider.name": "gcp.gemini" };
  modelDuration.record(seconds, error ? { ...attrs, "error.type": error } : attrs);
  if (usage) {
    tokenUsage.record(usage.inputTokens, { ...attrs, "gen_ai.token.type": "input" });
    tokenUsage.record(usage.outputTokens, { ...attrs, "gen_ai.token.type": "output" });
  }
}

export function recordSearch(seconds: number, mode: "hybrid" | "keyword") {
  searchDuration.record(seconds, { "atlas.search.mode": mode });
}

export function recordDocumentAttempt(seconds: number, outcome: "ready" | "failed" | "retry", mimeType?: string) {
  documentDuration.record(seconds, { "atlas.document.outcome": outcome, ...(mimeType ? { "atlas.document.type": mimeType } : {}) });
}

export function recordAgentRun(status: string, started: "person" | "trigger") {
  agentRuns.add(1, { "atlas.agent.run.status": status, "atlas.agent.run.started_by": started });
}

// Queue lengths, read when metrics are collected (every 15 s), not on every change.
export function observeQueue(name: string, counts: () => Promise<Record<string, number>>) {
  const gauge = meter.createObservableGauge("atlas.queue.jobs", { description: "Jobs in a queue, by state", unit: "{job}" });
  gauge.addCallback(async (result) => {
    const byState = await counts().catch(() => null); // Redis away: skip this reading
    for (const [state, n] of Object.entries(byState ?? {})) result.observe(n, { "messaging.destination.name": name, "atlas.queue.state": state });
  });
}

// Runs fn inside a span named for what it does; errors are recorded on it and re-thrown.
export function withSpan<T>(name: string, attributes: Attributes, fn: (span: Span) => Promise<T>, kind = SpanKind.INTERNAL): Promise<T> {
  return tracer.startActiveSpan(name, { kind, attributes }, (span) => runInSpan(span, fn));
}

async function runInSpan<T>(span: Span, fn: (span: Span) => Promise<T>): Promise<T> {
  try {
    return await fn(span);
  } catch (err) {
    span.recordException(err as Error);
    span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
    throw err;
  } finally {
    span.end();
  }
}

/* ── Across the queue ──
   A job is added in one process (an upload in the API) and run in another (the worker),
   often seconds later. The trace context travels in the job's data as W3C `traceparent`
   (and `tracestate`), so processing appears in the same trace as the upload that caused it,
   and an agent run in the same trace as the document that started it. */

export type TraceCarrier = Record<string, string>;

// The current trace, to put in a job. Empty when nothing is being traced.
export function traceCarrier(): TraceCarrier {
  const carrier: TraceCarrier = {};
  propagation.inject(context.active(), carrier);
  return carrier;
}

// Runs a job as a consumer span, a child of the span that added it (when there was one).
export function continueTrace<T>(carrier: TraceCarrier | undefined, name: string, attributes: Attributes, fn: (span: Span) => Promise<T>): Promise<T> {
  const parent = propagation.extract(ROOT_CONTEXT, carrier ?? {});
  return tracer.startActiveSpan(name, { kind: SpanKind.CONSUMER, attributes }, parent, (span) => runInSpan(span, fn));
}

// The trace id of the current span, for a log line or a response header. Undefined when off.
export function currentTraceId(): string | undefined {
  const ctx = trace.getActiveSpan()?.spanContext();
  return ctx && trace.isSpanContextValid(ctx) ? ctx.traceId : undefined;
}

// Sends what is still buffered. A no-op when telemetry is off.
export async function shutdownTelemetry(): Promise<void> {
  const shutdown = (globalThis as Record<symbol, unknown>)[Symbol.for("atlas.telemetry.shutdown")] as (() => Promise<void>) | undefined;
  await shutdown?.().catch(() => undefined);
}
