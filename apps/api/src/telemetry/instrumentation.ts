// OpenTelemetry for the API and the worker (ADR-023). Loaded before the app with
// `--import`, because instrumentations work by patching modules (http, express, pg,
// ioredis, undici, pino) as they are first imported: loaded later, they patch nothing.
//
// Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set: tests, CI and a plain `pnpm dev` pay
// nothing. The app itself only uses @opentelemetry/api, which does nothing without this.
/* eslint-disable no-restricted-properties -- this runs before the app and its config are
   loaded, and the OTEL_* variables are the SDK's own standard ones, read by it as well. */
import { register } from "node:module";
import { hideQueryValues } from "../http/hideQueryValues.js";

const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

if (endpoint) {
  // ESM modules cannot be patched after loading like CommonJS ones; this loader hook
  // (import-in-the-middle) lets instrumentations wrap them as they are imported.
  // Excluded:
  // - Atlas's own files. Only libraries are patched, so wrapping them is wasted work, and
  //   it fails noisily on modules that re-export (`export *`), such as db/schema.
  // - http and https. Built-ins are patched once already, through require; patched here too,
  //   every outgoing call (to MinIO) showed up as two identical nested spans (found live).
  register("@opentelemetry/instrumentation/hook.mjs", import.meta.url, {
    data: { exclude: [/\/apps\/api\/(src|dist)\//, "http", "https", "node:http", "node:https"] },
  });
  await start();
}

async function start() {
  const [
    { NodeSDK },
    { PeriodicExportingMetricReader },
    { resourceFromAttributes },
    { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION },
    { OTLPTraceExporter },
    { OTLPMetricExporter },
    { HttpInstrumentation },
    { ExpressInstrumentation },
    { PgInstrumentation },
    { IORedisInstrumentation },
    { UndiciInstrumentation },
    { PinoInstrumentation },
  ] = await Promise.all([
    import("@opentelemetry/sdk-node"),
    import("@opentelemetry/sdk-metrics"),
    import("@opentelemetry/resources"),
    import("@opentelemetry/semantic-conventions"),
    import("@opentelemetry/exporter-trace-otlp-proto"),
    import("@opentelemetry/exporter-metrics-otlp-proto"),
    import("@opentelemetry/instrumentation-http"),
    import("@opentelemetry/instrumentation-express"),
    import("@opentelemetry/instrumentation-pg"),
    import("@opentelemetry/instrumentation-ioredis"),
    import("@opentelemetry/instrumentation-undici"),
    import("@opentelemetry/instrumentation-pino"),
  ]);

  // One code base, two processes: name them apart so their traces and metrics can be told apart.
  const isWorker = process.argv.some((arg) => /worker\.(ts|js)$/.test(arg));
  const service = process.env.OTEL_SERVICE_NAME ?? (isWorker ? "atlas-worker" : "atlas-api");

  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: service,
      [ATTR_SERVICE_VERSION]: process.env.npm_package_version ?? "dev",
      "deployment.environment.name": process.env.NODE_ENV ?? "development",
    }),
    // Both read OTEL_EXPORTER_OTLP_ENDPOINT and send to /v1/traces and /v1/metrics there.
    traceExporter: new OTLPTraceExporter(),
    metricReaders: [new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter(), exportIntervalMillis: 15_000 })],
    instrumentations: [
      new HttpInstrumentation({
        // Probes arrive every few seconds; tracing them would bury everything else.
        ignoreIncomingRequestHook: (req) => req.url?.startsWith("/api/v1/health") ?? false,
        // As in the request log: the library hides only the names on its own list, and
        // Google's one-time code isn't on it.
        startIncomingSpanHook: (req) => (req.url?.includes("?") ? { "url.query": hideQueryValues(req.url).split("?", 2)[1] } : {}),
      }),
      new ExpressInstrumentation(),
      // Only queries that belong to something (a request, a job, a sweep). Values are never
      // recorded (enhancedDatabaseReporting stays off): they hold passwords' hashes and text.
      new PgInstrumentation({ requireParentSpan: true }),
      // BullMQ polls Redis without pause; without a parent, those commands are noise. Only
      // the command name is kept: arguments can be keys built from user ids or addresses.
      new IORedisInstrumentation({ requireParentSpan: true, dbStatementSerializer: (command) => command }),
      // Outgoing fetch: the Gemini calls. The key travels in a header, which is not recorded.
      new UndiciInstrumentation(),
      // Adds trace_id and span_id to every log line, so a line leads to its trace. Logs
      // stay on stdout, redacted as before (ADR-004); they are not sent anywhere else.
      new PinoInstrumentation({ disableLogSending: true }),
    ],
  });
  sdk.start();

  // The processes exit on their own after a signal (server.ts, worker.ts); they call this
  // first, through shutdownTelemetry(), so the last spans and metrics are sent.
  (globalThis as Record<symbol, unknown>)[Symbol.for("atlas.telemetry.shutdown")] = () => sdk.shutdown();
}
