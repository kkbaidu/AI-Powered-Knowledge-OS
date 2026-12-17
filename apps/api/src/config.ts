import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),

  POSTGRES_USER: z.string().min(1),
  POSTGRES_PASSWORD: z.string().min(1),
  POSTGRES_DB: z.string().min(1),
  POSTGRES_PORT: z.coerce.number().int().positive(),
  POSTGRES_HOST: z.string().default("localhost"),
  // "true" on AWS: connect over TLS and check the server's certificate (the image carries
  // Amazon RDS's certificate authorities). Off locally, where Postgres has no certificate.
  POSTGRES_SSL: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),

  REDIS_PORT: z.coerce.number().int().positive(),
  REDIS_HOST: z.string().default("localhost"),
  // "true" for ElastiCache with encryption in transit. Its certificates are publicly trusted.
  // ElastiCache's AUTH token. Unset locally, where Redis has no password.
  REDIS_PASSWORD: z.string().min(16).optional(),
  REDIS_TLS: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),

  // Where files are stored. With S3_BUCKET set: that AWS S3 bucket, with the credentials
  // the platform provides (an ECS task role), never a stored key; the bucket is created
  // by the infrastructure. Without it: MinIO, which needs the MINIO_* settings below.
  S3_BUCKET: z.string().min(3).optional(),
  AWS_REGION: z.string().min(1).optional(),
  // "true" on AWS, for the worker only: publish the queue backlog to CloudWatch every
  // minute, which the worker's autoscaling reads (ADR-031). Needs AWS_REGION.
  CLOUDWATCH_METRICS: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  // Set by ECS in every task, never by hand: the agent the worker asks for scale-in
  // protection while it has a job running (ADR-031). Unset locally.
  ECS_AGENT_URI: z.url().optional(),
  // Email (ADR-036): any SMTP server. Locally, Mailpit from docker-compose, which keeps
  // every message in a web inbox at http://localhost:8025 and delivers none. On AWS,
  // Amazon SES through its API with the task's own role, so no SMTP password (ADR-047).
  MAIL_TRANSPORT: z.enum(["smtp", "ses"]).default("smtp"),
  SMTP_HOST: z.string().min(1).optional(), // localhost when unset, outside production
  SMTP_PORT: z.coerce.number().int().positive().default(1025),
  SMTP_SECURE: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASSWORD: z.string().min(1).optional(),
  MAIL_FROM: z.string().min(3).optional(), // a placeholder when unset, outside production
  // The SQS queue SES reports bounces and complaints to (ADR-054). Unset locally: Mailpit
  // never bounces.
  EMAIL_EVENTS_QUEUE_URL: z.preprocess((v) => (v === "" ? undefined : v), z.url().optional()),
  // Where the web app is, for links in emails. Required in production: a link to
  // localhost in a real person's inbox is a broken product.
  APP_URL: z.url().optional(),
  // Sign in with Google (ADR-039): an OAuth client of type "Web application", whose
  // redirect URI is APP_URL/api/v1/auth/google/callback. Without both, the button is hidden.
  GOOGLE_CLIENT_ID: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(1).optional()),
  GOOGLE_CLIENT_SECRET: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(1).optional()),
  // Encrypts what Atlas keeps for connectors, such as Google Drive's refresh tokens
  // (ADR-043): 32 random bytes, base64. With the Google client, it turns the Drive
  // connector on. Make one with: openssl rand -base64 32
  CONNECTOR_SECRET_KEY: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z
      .string()
      .refine((v) => Buffer.from(v, "base64").length === 32, "must be 32 bytes, base64 (openssl rand -base64 32)")
      .optional(),
  ),
  // Only for the restore drill's check (src/restore-check.ts, ADR-033): the database a
  // restored copy came from, and the time it was restored to.
  RESTORE_SOURCE_HOST: z.string().min(1).optional(),
  RESTORE_POINT: z.iso.datetime({ offset: true }).optional(),
  MINIO_ROOT_USER: z.string().min(1).optional(),
  MINIO_ROOT_PASSWORD: z.string().min(1).optional(),
  MINIO_PORT: z.coerce.number().int().positive().default(9000),
  MINIO_HOST: z.string().default("localhost"),
  MINIO_BUCKET: z.string().min(3).default("atlas-documents"),

  // Only the worker needs it (it embeds documents), so the API starts without it.
  // Get one at https://aistudio.google.com/apikey
  // Empty counts as unset: .env.example ships `GEMINI_API_KEY=`, and Compose passes an
  // unset variable on as "". Either way the API starts without AI, as intended.
  GEMINI_API_KEY: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(1).optional()),

  // How many reverse proxies / load balancers sit in front of the API. Controls which
  // X-Forwarded-For entry is believed as the client IP (rate limiting depends on it).
  // 0 = none: the header is ignored, so clients cannot spoof their IP. Set it to the real
  // hop count in production, otherwise every client appears to share the proxy's address.
  TRUST_PROXY_HOPS: z.coerce.number().int().nonnegative().default(0),

  // No default on purpose: a built-in secret would be a known secret. HS256 needs a
  // key at least as long as the hash output (32 bytes) to be as strong as it claims.
  JWT_ACCESS_SECRET: z.string().min(32, "must be at least 32 characters"),
  // Lifetimes in seconds. Access tokens are short because they cannot be revoked
  // (verified without a DB hit); refresh tokens are long because they are revocable.
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(15 * 60),
  REFRESH_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(30 * 24 * 60 * 60),
  // After a refresh token is rotated, presenting the OLD one within this many seconds is
  // treated as a benign race (two tabs, a retry) and rejected without revoking the
  // session. Later than that it is treated as theft. 0 disables the grace period.
  REFRESH_REUSE_GRACE_SECONDS: z.coerce.number().int().nonnegative().default(10),
}).refine((e) => e.REFRESH_TOKEN_TTL_SECONDS > e.ACCESS_TOKEN_TTL_SECONDS, {
  path: ["REFRESH_TOKEN_TTL_SECONDS"],
  message: "must be longer than ACCESS_TOKEN_TTL_SECONDS",
}).superRefine((e, ctx) => {
  if (e.CLOUDWATCH_METRICS && !e.AWS_REGION) {
    ctx.addIssue({ code: "custom", path: ["AWS_REGION"], message: "is required with CLOUDWATCH_METRICS" });
  }
  if (!e.RESTORE_SOURCE_HOST !== !e.RESTORE_POINT) {
    ctx.addIssue({ code: "custom", path: ["RESTORE_POINT"], message: "and RESTORE_SOURCE_HOST go together" });
  }
  if (e.NODE_ENV === "production" && !e.APP_URL) {
    ctx.addIssue({ code: "custom", path: ["APP_URL"], message: "is required in production" });
  }
  if (!e.GOOGLE_CLIENT_ID !== !e.GOOGLE_CLIENT_SECRET) {
    ctx.addIssue({ code: "custom", path: ["GOOGLE_CLIENT_SECRET"], message: "and GOOGLE_CLIENT_ID go together" });
  }
  // Production mails real people: no default may stand in for where mail goes or who it's from.
  if (e.NODE_ENV === "production") {
    if (e.MAIL_TRANSPORT === "smtp" && !e.SMTP_HOST) {
      ctx.addIssue({ code: "custom", path: ["SMTP_HOST"], message: "is required in production, or MAIL_TRANSPORT=ses" });
    }
    if (!e.MAIL_FROM) ctx.addIssue({ code: "custom", path: ["MAIL_FROM"], message: "is required in production" });
  }
  if (e.EMAIL_EVENTS_QUEUE_URL && !e.AWS_REGION) {
    ctx.addIssue({ code: "custom", path: ["AWS_REGION"], message: "is required with EMAIL_EVENTS_QUEUE_URL" });
  }
  if (e.MAIL_TRANSPORT === "ses" && !e.AWS_REGION) {
    ctx.addIssue({ code: "custom", path: ["AWS_REGION"], message: "is required with MAIL_TRANSPORT=ses" });
  }
  if (!e.SMTP_USER !== !e.SMTP_PASSWORD) {
    ctx.addIssue({ code: "custom", path: ["SMTP_PASSWORD"], message: "and SMTP_USER go together" });
  }
  if (e.S3_BUCKET) {
    if (!e.AWS_REGION) ctx.addIssue({ code: "custom", path: ["AWS_REGION"], message: "is required with S3_BUCKET" });
    return;
  }
  for (const key of ["MINIO_ROOT_USER", "MINIO_ROOT_PASSWORD"] as const) {
    if (!e[key]) ctx.addIssue({ code: "custom", path: [key], message: "is required unless S3_BUCKET is set" });
  }
});

export class ConfigError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid environment configuration:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

// Pure and testable: takes an env object, returns frozen config or throws ConfigError.
export function parseConfig(env: NodeJS.ProcessEnv) {
  const result = envSchema.safeParse(env);

  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
    );
  }

  const e = result.data;

  return Object.freeze({
    env: e.NODE_ENV,
    port: e.PORT,
    isProduction: e.NODE_ENV === "production",
    trustProxyHops: e.TRUST_PROXY_HOPS,

    postgres: Object.freeze({
      host: e.POSTGRES_HOST,
      port: e.POSTGRES_PORT,
      user: e.POSTGRES_USER,
      password: e.POSTGRES_PASSWORD,
      database: e.POSTGRES_DB,
      ssl: e.POSTGRES_SSL,
    }),

    redis: Object.freeze({
      host: e.REDIS_HOST,
      port: e.REDIS_PORT,
      tls: e.REDIS_TLS,
      password: e.REDIS_PASSWORD,
    }),

    storage: Object.freeze(
      e.S3_BUCKET
        ? { kind: "s3" as const, bucket: e.S3_BUCKET, region: e.AWS_REGION! }
        : {
            kind: "minio" as const,
            bucket: e.MINIO_BUCKET,
            host: e.MINIO_HOST,
            port: e.MINIO_PORT,
            rootUser: e.MINIO_ROOT_USER!,
            rootPassword: e.MINIO_ROOT_PASSWORD!,
          },
    ),

    gemini: Object.freeze({ apiKey: e.GEMINI_API_KEY }),

    // Where the worker publishes its queue backlog; null: nowhere (local, tests).
    queueMetrics: e.CLOUDWATCH_METRICS ? Object.freeze({ region: e.AWS_REGION! }) : null,
    ecsAgentUri: e.ECS_AGENT_URI,
    restoreCheck:
      e.RESTORE_SOURCE_HOST && e.RESTORE_POINT
        ? Object.freeze({ sourceHost: e.RESTORE_SOURCE_HOST, point: new Date(e.RESTORE_POINT) })
        : null,

    email: Object.freeze({
      transport: e.MAIL_TRANSPORT === "ses" ? Object.freeze({ kind: "ses" as const, region: e.AWS_REGION! }) : Object.freeze({ kind: "smtp" as const }),
      smtp: Object.freeze({
        host: e.SMTP_HOST ?? "localhost",
        port: e.SMTP_PORT,
        secure: e.SMTP_SECURE,
        user: e.SMTP_USER,
        password: e.SMTP_PASSWORD,
      }),
      from: e.MAIL_FROM ?? "Atlas <no-reply@atlas.localhost>",
      events: e.EMAIL_EVENTS_QUEUE_URL ? Object.freeze({ queueUrl: e.EMAIL_EVENTS_QUEUE_URL, region: e.AWS_REGION! }) : null,
      // No trailing slash, so links can be built as `${appUrl}/...`.
      appUrl: (e.APP_URL ?? "http://localhost:3000").replace(/\/+$/, ""),
    }),

    google:
      e.GOOGLE_CLIENT_ID && e.GOOGLE_CLIENT_SECRET
        ? Object.freeze({ clientId: e.GOOGLE_CLIENT_ID, clientSecret: e.GOOGLE_CLIENT_SECRET })
        : null,

    // The Google Drive connector (ADR-043): the same OAuth client as sign-in, plus a key
    // to encrypt the tokens it keeps. Off without either.
    drive:
      e.GOOGLE_CLIENT_ID && e.GOOGLE_CLIENT_SECRET && e.CONNECTOR_SECRET_KEY
        ? Object.freeze({
            clientId: e.GOOGLE_CLIENT_ID,
            clientSecret: e.GOOGLE_CLIENT_SECRET,
            secretKey: Buffer.from(e.CONNECTOR_SECRET_KEY, "base64"),
          })
        : null,

    auth: Object.freeze({
      accessTokenSecret: e.JWT_ACCESS_SECRET,
      accessTokenTtlSeconds: e.ACCESS_TOKEN_TTL_SECONDS,
      refreshTokenTtlSeconds: e.REFRESH_TOKEN_TTL_SECONDS,
      refreshReuseGraceSeconds: e.REFRESH_REUSE_GRACE_SECONDS,
      // Secure cookies are only sent over HTTPS, so they are off outside production
      // (local development runs on plain http://localhost).
      secureCookies: e.NODE_ENV === "production",
    }),
  });
}

export type Config = ReturnType<typeof parseConfig>;

// Fail fast: a bad environment stops the process at boot with a clear message,
// instead of surfacing as a confusing error on the first request that needs it.
function loadConfig(): Config {
  try {
    return parseConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`❌ ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}

export const config = loadConfig();
