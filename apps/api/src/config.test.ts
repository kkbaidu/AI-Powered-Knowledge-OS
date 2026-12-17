import { describe, it, expect } from "vitest";
import { parseConfig, ConfigError } from "./config.js";

const validEnv = {
  POSTGRES_USER: "atlas",
  POSTGRES_PASSWORD: "secret",
  POSTGRES_DB: "atlas",
  POSTGRES_PORT: "5432",
  REDIS_PORT: "6379",
  MINIO_ROOT_USER: "minio",
  MINIO_ROOT_PASSWORD: "miniosecret",
  MINIO_PORT: "9000",
  JWT_ACCESS_SECRET: "test-secret-that-is-at-least-32-chars-long",
};

describe("parseConfig", () => {
  it("parses a valid environment and coerces numeric strings", () => {
    const cfg = parseConfig(validEnv);
    expect(cfg.postgres.port).toBe(5432);
    expect(cfg.redis.port).toBe(6379);
    expect(cfg.postgres.user).toBe("atlas");
  });

  it("applies defaults for optional values", () => {
    const cfg = parseConfig(validEnv);
    expect(cfg.port).toBe(4000);
    expect(cfg.env).toBe("development");
    expect(cfg.postgres.host).toBe("localhost");
    expect(cfg.isProduction).toBe(false);
  });

  it("throws ConfigError naming every missing variable", () => {
    const broken: Record<string, string | undefined> = { ...validEnv };
    delete broken.POSTGRES_PASSWORD;
    delete broken.REDIS_PORT;
    try {
      parseConfig(broken);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const issues = (err as ConfigError).issues.join("\n");
      expect(issues).toContain("POSTGRES_PASSWORD");
      expect(issues).toContain("REDIS_PORT");
    }
  });

  it("rejects a malformed port", () => {
    expect(() => parseConfig({ ...validEnv, POSTGRES_PORT: "not-a-number" })).toThrow(ConfigError);
    expect(() => parseConfig({ ...validEnv, POSTGRES_PORT: "-1" })).toThrow(ConfigError);
  });

  it("rejects an invalid NODE_ENV", () => {
    expect(() => parseConfig({ ...validEnv, NODE_ENV: "staging" })).toThrow(ConfigError);
  });

  it("returns an immutable config", () => {
    const cfg = parseConfig(validEnv);
    expect(Object.isFrozen(cfg)).toBe(true);
    expect(Object.isFrozen(cfg.postgres)).toBe(true);
    expect(Object.isFrozen(cfg.auth)).toBe(true);
  });
});

describe("parseConfig: Gemini", () => {
  it("treats an empty key as unset, so the API starts without AI", () => {
    expect(parseConfig({ ...validEnv, GEMINI_API_KEY: "" }).gemini.apiKey).toBeUndefined();
    expect(parseConfig({ ...validEnv, GEMINI_API_KEY: "k" }).gemini.apiKey).toBe("k");
  });
});

describe("parseConfig: trust proxy", () => {
  it("defaults to 0 hops (X-Forwarded-For is ignored) and coerces overrides", () => {
    expect(parseConfig(validEnv).trustProxyHops).toBe(0);
    expect(parseConfig({ ...validEnv, TRUST_PROXY_HOPS: "2" }).trustProxyHops).toBe(2);
  });

  it("rejects a negative or fractional hop count", () => {
    expect(() => parseConfig({ ...validEnv, TRUST_PROXY_HOPS: "-1" })).toThrow(ConfigError);
    expect(() => parseConfig({ ...validEnv, TRUST_PROXY_HOPS: "1.5" })).toThrow(ConfigError);
  });
});

describe("parseConfig: auth", () => {
  it("defaults to a 15 minute access token and a 30 day refresh token", () => {
    const cfg = parseConfig(validEnv);
    expect(cfg.auth.accessTokenTtlSeconds).toBe(900);
    expect(cfg.auth.refreshTokenTtlSeconds).toBe(2_592_000);
    expect(cfg.auth.accessTokenSecret).toBe(validEnv.JWT_ACCESS_SECRET);
  });

  it("defaults the refresh reuse grace period to 10 seconds and allows 0 to disable it", () => {
    expect(parseConfig(validEnv).auth.refreshReuseGraceSeconds).toBe(10);
    expect(
      parseConfig({ ...validEnv, REFRESH_REUSE_GRACE_SECONDS: "0" }).auth.refreshReuseGraceSeconds,
    ).toBe(0);
    expect(() => parseConfig({ ...validEnv, REFRESH_REUSE_GRACE_SECONDS: "-1" })).toThrow(ConfigError);
    expect(() => parseConfig({ ...validEnv, REFRESH_REUSE_GRACE_SECONDS: "2.5" })).toThrow(ConfigError);
  });

  it("only marks cookies Secure in production", () => {
    expect(parseConfig(validEnv).auth.secureCookies).toBe(false);
    expect(parseConfig({ ...validEnv, NODE_ENV: "test" }).auth.secureCookies).toBe(false);
    expect(parseConfig({ ...validEnv, NODE_ENV: "production", APP_URL: "https://atlas.example.com", SMTP_HOST: "mail", MAIL_FROM: "Atlas <a@example.com>" }).auth.secureCookies).toBe(true);
  });

  it("coerces TTL overrides to numbers", () => {
    const cfg = parseConfig({
      ...validEnv,
      ACCESS_TOKEN_TTL_SECONDS: "60",
      REFRESH_TOKEN_TTL_SECONDS: "3600",
    });
    expect(cfg.auth.accessTokenTtlSeconds).toBe(60);
    expect(cfg.auth.refreshTokenTtlSeconds).toBe(3600);
  });

  it("requires JWT_ACCESS_SECRET (there is no default)", () => {
    const broken: Record<string, string | undefined> = { ...validEnv };
    delete broken.JWT_ACCESS_SECRET;
    expect(() => parseConfig(broken)).toThrow(ConfigError);
  });

  it("rejects a secret shorter than 32 characters", () => {
    expect(() => parseConfig({ ...validEnv, JWT_ACCESS_SECRET: "x".repeat(31) })).toThrow(
      ConfigError,
    );
    expect(() => parseConfig({ ...validEnv, JWT_ACCESS_SECRET: "x".repeat(32) })).not.toThrow();
  });

  it("rejects non-positive or non-integer TTLs", () => {
    for (const bad of ["0", "-5", "1.5", "abc"]) {
      expect(() => parseConfig({ ...validEnv, ACCESS_TOKEN_TTL_SECONDS: bad })).toThrow(ConfigError);
    }
  });

  it("rejects a refresh TTL that is not longer than the access TTL", () => {
    try {
      parseConfig({
        ...validEnv,
        ACCESS_TOKEN_TTL_SECONDS: "900",
        REFRESH_TOKEN_TTL_SECONDS: "900",
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).issues.join("\n")).toContain("REFRESH_TOKEN_TTL_SECONDS");
    }
  });
});

describe("parseConfig: storage", () => {
  const withoutMinio: Record<string, string> = { ...validEnv };
  delete withoutMinio.MINIO_ROOT_USER;
  delete withoutMinio.MINIO_ROOT_PASSWORD;

  it("uses MinIO by default, with its credentials", () => {
    expect(parseConfig(validEnv).storage).toEqual({
      kind: "minio",
      bucket: "atlas-documents",
      host: "localhost",
      port: 9000,
      rootUser: "minio",
      rootPassword: "miniosecret",
    });
  });

  it("uses AWS S3 when S3_BUCKET is set, with no stored keys", () => {
    const cfg = parseConfig({ ...withoutMinio, S3_BUCKET: "atlas-docs-123", AWS_REGION: "eu-north-1" });
    expect(cfg.storage).toEqual({ kind: "s3", bucket: "atlas-docs-123", region: "eu-north-1" });
  });

  it("needs a region for S3, and MinIO's credentials otherwise", () => {
    expect(() => parseConfig({ ...withoutMinio, S3_BUCKET: "atlas-docs-123" })).toThrow(/AWS_REGION/);
    expect(() => parseConfig(withoutMinio)).toThrow(/MINIO_ROOT_USER[\s\S]*MINIO_ROOT_PASSWORD/);
  });
});

describe("parseConfig: queue metrics", () => {
  it("publishes nowhere by default", () => {
    expect(parseConfig(validEnv).queueMetrics).toBeNull();
  });

  it("sends email through Mailpit on localhost unless told otherwise", () => {
    expect(parseConfig(validEnv).email).toEqual({
      transport: { kind: "smtp" },
      smtp: { host: "localhost", port: 1025, secure: false, user: undefined, password: undefined },
      from: "Atlas <no-reply@atlas.localhost>",
      appUrl: "http://localhost:3000",
      events: null,
    });
    expect(parseConfig({ ...validEnv, APP_URL: "https://atlas.example.com/" }).email.appUrl).toBe("https://atlas.example.com");
  });

  it("reads bounces from a queue only when one is set, and needs the region for it", () => {
    const queueUrl = "https://sqs.eu-north-1.amazonaws.com/000000000000/atlas-email-events";
    expect(parseConfig({ ...validEnv, EMAIL_EVENTS_QUEUE_URL: "" }).email.events).toBeNull();
    expect(() => parseConfig({ ...validEnv, EMAIL_EVENTS_QUEUE_URL: queueUrl })).toThrow(/AWS_REGION/);
    expect(parseConfig({ ...validEnv, EMAIL_EVENTS_QUEUE_URL: queueUrl, AWS_REGION: "eu-north-1" }).email.events).toEqual({
      queueUrl,
      region: "eu-north-1",
    });
  });

  it("requires APP_URL in production, and an SMTP user and password together", () => {
    expect(() => parseConfig({ ...validEnv, NODE_ENV: "production" })).toThrow(/APP_URL/);
    expect(() => parseConfig({ ...validEnv, SMTP_USER: "atlas" })).toThrow(/SMTP_PASSWORD/);
  });

  it("won't send production mail through a default host or from a placeholder address", () => {
    const prod = { ...validEnv, NODE_ENV: "production", APP_URL: "https://atlas.example.com" };
    expect(() => parseConfig(prod)).toThrow(/SMTP_HOST/);
    expect(() => parseConfig(prod)).toThrow(/MAIL_FROM/);
    expect(parseConfig({ ...prod, SMTP_HOST: "mailpit", MAIL_FROM: "Atlas <no-reply@example.com>" }).email.smtp.host).toBe("mailpit");
  });

  it("sends through Amazon SES in its region when told to", () => {
    expect(() => parseConfig({ ...validEnv, MAIL_TRANSPORT: "ses" })).toThrow(/AWS_REGION/);
    const ses = parseConfig({
      ...validEnv,
      NODE_ENV: "production",
      APP_URL: "https://atlas.example.com",
      MAIL_TRANSPORT: "ses",
      AWS_REGION: "eu-north-1",
      MAIL_FROM: "Atlas <no-reply@example.com>",
    });
    expect(ses.email.transport).toEqual({ kind: "ses", region: "eu-north-1" });
    expect(ses.email.from).toBe("Atlas <no-reply@example.com>");
  });

  it("turns Google sign-in on only with both its settings, and treats empty as unset", () => {
    expect(parseConfig(validEnv).google).toBeNull();
    expect(parseConfig({ ...validEnv, GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "" }).google).toBeNull();
    expect(() => parseConfig({ ...validEnv, GOOGLE_CLIENT_ID: "id.apps.googleusercontent.com" })).toThrow(/GOOGLE_CLIENT_SECRET/);
    expect(parseConfig({ ...validEnv, GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "s" }).google).toEqual({
      clientId: "id",
      clientSecret: "s",
    });
  });

  it("has no restore check unless both of its settings are given", () => {
    expect(parseConfig(validEnv).restoreCheck).toBeNull();
    expect(
      parseConfig({ ...validEnv, RESTORE_SOURCE_HOST: "db.internal", RESTORE_POINT: "2026-12-16T09:00:00Z" }).restoreCheck,
    ).toEqual({ sourceHost: "db.internal", point: new Date("2026-12-16T09:00:00Z") });
    expect(() => parseConfig({ ...validEnv, RESTORE_SOURCE_HOST: "db.internal" })).toThrow(/RESTORE_POINT/);
    expect(() => parseConfig({ ...validEnv, RESTORE_SOURCE_HOST: "db.internal", RESTORE_POINT: "yesterday" })).toThrow(
      /RESTORE_POINT/,
    );
  });

  it("publishes to CloudWatch in the given region when CLOUDWATCH_METRICS is true", () => {
    expect(parseConfig({ ...validEnv, CLOUDWATCH_METRICS: "true", AWS_REGION: "eu-north-1" }).queueMetrics).toEqual({ region: "eu-north-1" });
    expect(() => parseConfig({ ...validEnv, CLOUDWATCH_METRICS: "true" })).toThrow(/AWS_REGION/);
  });
});

describe("parseConfig: TLS", () => {
  it("is off by default, for local Postgres and Redis", () => {
    const cfg = parseConfig(validEnv);
    expect(cfg.postgres.ssl).toBe(false);
    expect(cfg.redis.tls).toBe(false);
  });

  it("turns on with \"true\" and rejects anything else", () => {
    const cfg = parseConfig({ ...validEnv, POSTGRES_SSL: "true", REDIS_TLS: "true" });
    expect(cfg.postgres.ssl).toBe(true);
    expect(cfg.redis.tls).toBe(true);
    expect(cfg.redis.password).toBeUndefined();
    expect(() => parseConfig({ ...validEnv, POSTGRES_SSL: "yes" })).toThrow(ConfigError);
  });
});
