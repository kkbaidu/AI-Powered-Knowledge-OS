import express, { type Express } from "express";
import { requestId } from "./http/middleware/requestId.js";
import { auditContext } from "./http/middleware/auditContext.js";
import { httpLogger } from "./http/middleware/httpLogger.js";
import { errorHandler } from "./http/middleware/errorHandler.js";
import { notFound } from "./http/middleware/notFound.js";
import type { Config } from "./config.js";
import { healthRouter, type HealthDeps } from "./http/routes/health.js";
import { authRouter } from "./http/routes/auth.js";
import type { OAuthProvider } from "./auth/google.js";
import { organizationsRouter } from "./http/routes/organizations.js";
import { acceptInvitationRouter } from "./http/routes/invitations.js";
import { driveCallbackRouter, type DriveDeps } from "./http/routes/drive.js";
import { calendarRouter } from "./http/routes/calendar.js";
import type { CalendarDeps } from "./dates/googleSync.js";
import { createDb } from "./db/client.js";
import type { RateLimiter } from "./infra/rateLimiter.js";
import type { AgentModel } from "./ai/agentModel.js";
import type { ChatModel } from "./ai/chat.js";
import type { EmbeddingProvider } from "./ai/embeddings.js";
import type { DocumentQueue } from "./infra/documentQueue.js";
import type { FileStorage } from "./infra/storage.js";
import type { AuthRateLimits } from "./auth/rateLimitPolicy.js";

// Everything the app needs injected. Config is passed in (not imported) so tests can
// build an app with their own settings.
export type AppDependencies = HealthDeps & {
  auth: Config["auth"];
  rateLimiter: RateLimiter;
  storage: FileStorage;
  documentQueue: DocumentQueue;
  // Embeds search questions. Without it, search uses keywords only.
  embedder?: EmbeddingProvider;
  // Writes chat answers. Without it, chat answers 503.
  chatModel?: ChatModel;
  // Runs agents. Without it, agent runs answer 503.
  agentModel?: AgentModel;
  // Override the default limits (tests use tiny ones).
  rateLimits?: AuthRateLimits;
  // Reverse proxies in front of the API. 0 ignores X-Forwarded-For (see config.ts).
  trustProxyHops?: number;
  // Where the web app is, for links in emails (config.email.appUrl).
  appUrl?: string;
  // Sign in with Google, when configured (ADR-039).
  google?: OAuthProvider;
  // The Google Drive connector, when configured (ADR-043).
  drive?: DriveDeps["drive"];
  // Google Calendar for dates read from documents, when configured (ADR-058).
  calendar?: CalendarDeps;
};

// Exported so a test can prove the largest legitimate auth body still fits.
export const AUTH_BODY_LIMIT = "4kb";

export function createApp(deps: AppDependencies): Express {
  const app = express();
  app.disable("x-powered-by"); // do not advertise the framework
  // Decides which address req.ip reports, and so who a rate limit counts as "one client".
  app.set("trust proxy", deps.trustProxyHops ?? false);

  app.use(requestId);
  app.use(auditContext);
  app.use(httpLogger);
  // The auth routes are unauthenticated and their largest legitimate body (a register
  // request with every field at its maximum, fully JSON-escaped) is under 2 KB. Parse them
  // with a 4 KB cap BEFORE the general parser; body-parser skips a request that is already
  // parsed. Without this, anyone could make us buffer and parse 1 MB per request on
  // /login and /register, and requests failing validation never consume rate-limit budget.
  app.use("/api/v1/auth", express.json({ limit: AUTH_BODY_LIMIT }));
  app.use(express.json({ limit: "1mb" })); // oversize bodies become 413 via the error handler

  // One Drizzle instance wrapping the shared pool (see db/client.ts).
  const db = createDb(deps.pgPool);

  app.use("/api/v1", healthRouter(deps));
  app.use("/api/v1/auth", authRouter({
      db,
      auth: deps.auth,
      rateLimiter: deps.rateLimiter,
      appUrl: deps.appUrl ?? "http://localhost:3000",
      ...(deps.rateLimits ? { rateLimits: deps.rateLimits } : {}),
      ...(deps.google ? { google: deps.google } : {}),
      ...(deps.drive ? { drive: deps.drive } : {}),
      ...(deps.calendar ? { calendar: deps.calendar } : {}),
    }));
  app.use(
    "/api/v1/organizations",
    organizationsRouter({
      db,
      auth: deps.auth,
      storage: deps.storage,
      documentQueue: deps.documentQueue,
      rateLimiter: deps.rateLimiter,
      appUrl: deps.appUrl ?? "http://localhost:3000",
      ...(deps.embedder ? { embedder: deps.embedder } : {}),
      ...(deps.chatModel ? { chatModel: deps.chatModel } : {}),
      ...(deps.agentModel ? { agentModel: deps.agentModel } : {}),
      ...(deps.drive ? { drive: deps.drive } : {}),
      ...(deps.calendar ? { calendar: deps.calendar } : {}),
    }),
  );
  app.use(
    "/api/v1/connectors",
    calendarRouter({ db, auth: deps.auth, appUrl: deps.appUrl ?? "http://localhost:3000", ...(deps.calendar ? { calendar: deps.calendar } : {}) }),
  );
  app.use(
    "/api/v1/connectors",
    driveCallbackRouter({
      db,
      storage: deps.storage,
      documentQueue: deps.documentQueue,
      appUrl: deps.appUrl ?? "http://localhost:3000",
      secureCookies: deps.auth.secureCookies,
      ...(deps.drive ? { drive: deps.drive } : {}),
    }),
  );
  app.use("/api/v1/invitations", acceptInvitationRouter({ db, auth: deps.auth }));

  app.use(notFound);
  app.use(errorHandler);

  return app;
}