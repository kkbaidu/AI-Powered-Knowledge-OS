# ADR-023: Traces and metrics with OpenTelemetry

Status: Accepted · Date: 2026-12-14

## Context
ADR-004 gave every request an id and every log line structure, and ended on "what would
you add at scale: trace context instead of a home-made id, metrics, log shipping". Atlas now
has two processes (API and worker), a queue between them, and a paid model behind most
features. A request id cannot follow an upload into the worker, and nothing said how long
search takes, how many tokens chat uses, or whether the queue is falling behind.

## What it does
- **Traces.** Each request is a trace: Express middleware and handlers, every Postgres query,
  Redis commands, MinIO calls and Gemini calls, each a span with its duration.
- **Across the queue.** A job carries the trace that added it (W3C `traceparent` in its data),
  so one trace runs from an upload, through processing in the worker (extract, embed, store),
  to any agent run that document starts.
- **Metrics.** Request rate, errors and duration per route; tokens and duration per model call
  (`gen_ai.*`); search duration by mode; document processing by outcome; agent runs by outcome
  and by who started them; queue lengths by state.
- **Logs** keep going to stdout, redacted as before, now with `trace_id` and `span_id`; every
  response carries `X-Trace-Id`. From a reported error to its trace is one search.
- **Locally:** `docker compose --profile observability up -d` starts Grafana with Tempo and
  Prometheus behind an OpenTelemetry collector, and an "Atlas overview" dashboard (9 panels).

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| OpenTelemetry, sent over OTLP | Vendor-neutral: the same code reports to Grafana here and to Datadog, Honeycomb or a cloud's own backend later, by changing one URL | More packages than a vendor's agent |
| Off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set | Tests, CI and a plain `pnpm dev` load none of it. The app code only uses `@opentelemetry/api`, which does nothing without the SDK | Someone has to set it in each environment |
| The SDK is loaded with `node --import`, before the app | Instrumentations patch libraries as they are first imported; loaded later, they patch nothing. Also, a meter taken before the SDK starts stays a no-op for good (found writing the tests) | Two entry points to keep in step (scripts) |
| The ESM hook skips Atlas's own files, and `http`/`https` | Only libraries need patching; wrapping app modules failed noisily on `export *`. Built-ins are patched once through `require` already: patched twice, every MinIO call appeared as two identical nested spans (found live) | Revisit if a library is imported only as ESM and goes unseen |
| Trace context travels in the job's data, written by hand | Twenty lines (`traceCarrier`, `continueTrace`) instead of a plugin, and explainable: inject on `add`, extract in the processor, start a consumer span as its child | A child, not a link: a job retried an hour later stays in the upload's trace |
| Model calls are measured by wrapping the interfaces (`ChatModel`, `AgentModel`, `EmbeddingProvider`) | One file for all model telemetry; the Gemini clients and the test fakes are untouched | None |
| The chat stream's span runs each step of the stream inside it | An async generator runs in the context of whoever asks for the next event, so Gemini's HTTP call landed beside the chat span, not under it. Each `next()` now runs inside the span (tested; the test fails without it) | A little more code than a plain `for await` |
| Spans carry sizes, tokens and timings, never text | Prompts, answers, questions and documents are people's data. No query text on search spans; Redis spans keep only the command name; SQL is recorded without values | Debugging a bad answer needs the app's own records, not the trace |
| Metric names follow the conventions where they exist (`gen_ai.client.token.usage`, `http.server.request.duration`), the rest are `atlas.*` | Standard dashboards and alerts work on them; seconds as the unit, as the conventions ask | None |
| Queries without a parent span are dropped (Postgres, Redis) | BullMQ polls Redis without pause; those commands would bury everything else. The sweep runs in a span of its own so its queries stay visible | A query run outside any request or job goes unseen |
| Health probes are not traced | Orchestrators poll them every few seconds (as for logs, ADR-004) | None |
| One `grafana/otel-lgtm` container for local use, behind a Compose profile | All of Grafana, Tempo, Prometheus, Loki and a collector in one image: one command, nothing to wire. Started only when asked | Not for production: one container, no auth (bound to 127.0.0.1) |

## Measured (live, with Gemini)
- An upload's trace: 41 spans over both services. API: auth queries, the file to MinIO
  (`PUT`), the insert, the enqueue (`evalsha`). Worker, same trace: claim, `document.extract`
  220 ms, `document.embed` 651 ms (Gemini 635 ms of it), `document.store` 12 ms in one
  transaction. The worker's log line for it carried the same `trace_id`.
- A chat answer: search 1.17 s, of which embedding the question was 1.15 s; the model's first
  words after 479 ms; 752 input and 20 output tokens on the span. No attribute contained the
  question's text (checked).
- Over 14 searches, search p95 was 2.0 s and embeddings p95 1.6 s: embedding the question,
  not the database, is most of search's time. The first thing worth caching.
- 8 unit tests: the trace across a queue, a job with no trace, errors on spans, chat tokens
  and no text, Stop closing the model's stream, a failed answer, the HTTP call under the chat
  span, agent step tokens.

## Known limitations
- Logs are not shipped to Loki yet: they stay on stdout with trace ids.
- No alerts; the dashboard is for looking, not for paging anyone.
- Sampling is "everything": right for a demo, too much at real traffic (then: tail sampling in
  the collector, keeping errors and slow traces).
- The web app is not traced; traces start at the API.

## Interview notes
- *How does a trace follow work into a queue?* The producer writes the trace context into the
  message (W3C `traceparent`); the consumer reads it and starts its span as a child. Nothing in
  BullMQ knows about tracing.
- *Why load the SDK with `--import`?* Instrumentation patches modules at import time; if the
  app imports `pg` first, there is nothing left to patch.
- *What would you not put on a span?* Anything a person wrote or a document contains. Spans go
  to a different system with different access rules, and usually longer retention.
- *What did tracing find?* Search was slow because of the question's embedding call, not SQL;
  and every MinIO call was traced twice, because `http` was patched through two loaders.
