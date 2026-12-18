import { createServer } from "node:http";
import { config } from "./config.js";
import { logger } from "./logger.js";
import { createApp } from "./app.js";
import { createPostgresPool } from "./infra/postgres.js";
import { createRedisClient } from "./infra/redis.js";
import { createRedisRateLimiter } from "./infra/rateLimiter.js";
import { createGeminiEmbeddings } from "./ai/gemini.js";
import { hedgedQueries } from "./ai/hedge.js";
import { createGeminiAgent } from "./ai/geminiAgent.js";
import { createGeminiChat } from "./ai/geminiChat.js";
import { createDocumentQueue } from "./infra/documentQueue.js";
import { createGoogleProvider } from "./auth/google.js";
import { createGoogleCalendar } from "./connectors/googleCalendar.js";
import { createGoogleDrive } from "./connectors/googleDrive.js";
import { createSecretBox } from "./infra/secretBox.js";
import { createS3Storage } from "./infra/storage.js";
import { shutdownTelemetry } from "./telemetry/index.js";
import { measuredAgentModel, measuredChatModel, measuredEmbeddings } from "./telemetry/models.js";

async function main() {
  const pgPool = createPostgresPool(config.postgres);
  const redis = createRedisClient(config.redis);
  const documentQueue = createDocumentQueue(config.redis);

  // A person is waiting: no retries, and a second request when the first is slow (ADR-056).
  // A question normally embeds in under a second; the hedge covers Gemini's slow few, and the
  // timeout bounds the wait. If both fail, search falls back to keywords.
  const embedder = config.gemini.apiKey
    ? measuredEmbeddings(
        hedgedQueries(createGeminiEmbeddings({ apiKey: config.gemini.apiKey, timeoutMs: 8_000, retryDelaysMs: [] }), 1_500),
      )
    : undefined;
  // Measured: a span and metrics per call (ADR-023); nothing when telemetry is off.
  const chatModel = config.gemini.apiKey ? measuredChatModel(createGeminiChat({ apiKey: config.gemini.apiKey })) : undefined;
  const agentModel = config.gemini.apiKey ? measuredAgentModel(createGeminiAgent({ apiKey: config.gemini.apiKey })) : undefined;
  if (!embedder) logger.warn("GEMINI_API_KEY is not set: search will use keywords only, and chat and agents are off");

  let shuttingDown = false;
  const app = createApp({
    pgPool,
    redis,
    auth: config.auth,
    rateLimiter: createRedisRateLimiter(redis),
    storage: createS3Storage(config.storage),
    documentQueue,
    ...(embedder ? { embedder } : {}),
    ...(chatModel ? { chatModel } : {}),
    ...(agentModel ? { agentModel } : {}),
    trustProxyHops: config.trustProxyHops,
    appUrl: config.email.appUrl,
    ...(config.google ? { google: createGoogleProvider(config.google) } : {}),
    ...(config.drive ? { drive: { google: createGoogleDrive(config.drive), secrets: createSecretBox(config.drive.secretKey) } } : {}),
    // Google Calendar (ADR-058): the same OAuth client and connector key as Drive.
    ...(config.drive ? { calendar: { google: createGoogleCalendar(config.drive), secrets: createSecretBox(config.drive.secretKey) } } : {}),
    isShuttingDown: () => shuttingDown,
  });
  const server = createServer(app);

  server.listen(config.port, () => {
    logger.info(`Atlas API listening on port ${config.port}`);
  });

  async function shutdown(signal: string): Promise<void> {
    logger.info(`Received ${signal}, shutting down gracefully...`);
    shuttingDown = true; // readiness now returns 503 so traffic drains away

    server.close(async () => {
      logger.info("HTTP server closed, no longer accepting connections");
      await pgPool.end();
      redis.disconnect();
      await documentQueue.close();
      await shutdownTelemetry(); // send the last spans and metrics
      logger.info("Connections closed. Exiting.");
      process.exit(0);
    });

    // Safety net: if something hangs, don't wait forever
    setTimeout(() => {
      logger.error("Forced shutdown after 10s timeout");
      process.exit(1);
    }, 10_000).unref();
  }

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  logger.error(err, "Failed to start server");
  process.exit(1);
});