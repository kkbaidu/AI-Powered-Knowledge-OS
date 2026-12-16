import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import type { Redis } from "ioredis";
import { config } from "../config.js";
import { createApp } from "../app.js";
import { createDb } from "../db/client.js";
import { oauthIdentities, users } from "../db/schema/index.js";
import { createPostgresPool } from "../infra/postgres.js";
import { testAuthConfig } from "../test/auth.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { assertDatabaseReady, unique } from "../test/integration.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { createMemoryStorage } from "../test/storage.js";
import type { ExternalProfile, OAuthProvider } from "./google.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const APP = "https://atlas.example.com";

// Stands in for Google: whatever profile a test sets is who "Google" says signed in. The
// real token checks are unit-tested in google.test.ts.
let nextProfile: ExternalProfile;
const exchanged: string[] = [];
const fakeGoogle: OAuthProvider = {
  authorizationUrl: (attempt, redirectUri) =>
    `https://accounts.google.test/auth?state=${attempt.state}&redirect_uri=${encodeURIComponent(redirectUri)}`,
  exchange: async (code) => {
    exchanged.push(code);
    return nextProfile;
  },
};

const deps = {
  storage: createMemoryStorage(),
  documentQueue: noopDocumentQueue,
  auth: testAuthConfig,
  rateLimiter: noopRateLimiter,
  pgPool: pool,
  redis,
  appUrl: APP,
};
const app = createApp({ ...deps, google: fakeGoogle });

const PASSWORD = "correct-horse-battery";
const emails: string[] = [];
const newEmail = () => {
  const email = `${unique("gg")}@example.com`;
  emails.push(email);
  return email;
};
const profile = (email: string, extra: Partial<ExternalProfile> = {}): ExternalProfile => ({
  subject: unique("sub"),
  email,
  emailVerified: true,
  name: "Ada Lovelace",
  ...extra,
});

// Leaves for "Google" and comes back, as a browser would: the cookie from the first
// redirect rides along to the callback.
async function signInWithGoogle(who: ExternalProfile, tamper: { state?: string; noCookie?: boolean } = {}) {
  nextProfile = who;
  const start = await request(app).get("/api/v1/auth/google");
  expect(start.status).toBe(303);
  const state = new URL(start.headers.location!).searchParams.get("state")!;
  const cookie = (start.headers["set-cookie"] as unknown as string[]).find((c) => c.startsWith("oauth_google="))!;
  const callback = request(app).get(`/api/v1/auth/google/callback?code=c-${state.slice(0, 6)}&state=${tamper.state ?? state}`);
  const res = tamper.noCookie ? await callback : await callback.set("Cookie", cookie.split(";")[0]!);
  const cookies = (res.headers["set-cookie"] as unknown as string[] | undefined) ?? [];
  return { start, res, location: res.headers.location as string, refresh: cookies.find((c) => c.startsWith("refresh_token=") && !c.startsWith("refresh_token=;")) };
}

const userBy = async (email: string) => (await db.select().from(users).where(eq(users.email, email)))[0];
const identitiesOf = (userId: string) => db.select().from(oauthIdentities).where(eq(oauthIdentities.userId, userId));

beforeAll(async () => {
  await assertDatabaseReady(pool);
});

afterAll(async () => {
  if (emails.length) await db.delete(users).where(inArray(users.email, emails));
  await pool.end();
});

describe("Sign in with Google", () => {
  it("is offered only when configured", async () => {
    const on = await request(app).get("/api/v1/auth/providers");
    expect(on.body.data).toEqual({ google: true });
    const without = createApp(deps);
    expect((await request(without).get("/api/v1/auth/providers")).body.data).toEqual({ google: false });
    const start = await request(without).get("/api/v1/auth/google");
    expect(start.headers.location).toBe(`${APP}/#signin-error=google_unavailable`);
  });

  it("sends the browser to Google with a short-lived, Lax cookie for the way back", async () => {
    const { start } = await signInWithGoogle(profile(newEmail()));
    expect(start.headers.location).toContain(encodeURIComponent(`${APP}/api/v1/auth/google/callback`));
    const cookie = (start.headers["set-cookie"] as unknown as string[])[0]!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).toMatch(/Path=\/api\/v1\/auth\/google/);
    expect(cookie).toMatch(/Max-Age=600/);
  });

  it("creates a confirmed account with no password for someone new, and signs them in", async () => {
    const email = newEmail();
    const { location, refresh, res } = await signInWithGoogle(profile(email));
    expect(location).toBe(`${APP}/`);
    expect(refresh).toBeDefined();
    // The attempt's cookie is cleared on the way back.
    expect((res.headers["set-cookie"] as unknown as string[]).some((c) => c.startsWith("oauth_google=;"))).toBe(true);

    const user = await userBy(email);
    expect(user).toMatchObject({ status: "active", passwordHash: null, displayName: "Ada Lovelace" });
    expect(await identitiesOf(user!.id)).toHaveLength(1);
    // A password sign-in has nothing to check against.
    expect((await request(app).post("/api/v1/auth/login").send({ email, password: PASSWORD })).status).toBe(401);
  });

  it("finds a returning person by Google's subject, even after their address changed", async () => {
    const email = newEmail();
    const first = profile(email);
    await signInWithGoogle(first);
    const again = await signInWithGoogle({ ...first, email: newEmail() });
    expect(again.refresh).toBeDefined();
    const user = await userBy(email);
    expect(await identitiesOf(user!.id)).toHaveLength(1);
  });

  it("links to an existing confirmed account and keeps its password", async () => {
    const email = newEmail();
    await request(app).post("/api/v1/auth/register").send({ email, password: PASSWORD });
    await db.update(users).set({ status: "active" }).where(eq(users.email, email));

    const { refresh } = await signInWithGoogle(profile(email));
    expect(refresh).toBeDefined();
    const user = await userBy(email);
    expect(user!.passwordHash).not.toBeNull();
    expect(await identitiesOf(user!.id)).toHaveLength(1);
    expect((await request(app).post("/api/v1/auth/login").send({ email, password: PASSWORD })).status).toBe(200);
  });

  it("confirms an unconfirmed account through Google, and drops the password nobody proved", async () => {
    const email = newEmail();
    // Someone signed up with this address first, and never confirmed it.
    await request(app).post("/api/v1/auth/register").send({ email, password: PASSWORD });

    const { refresh } = await signInWithGoogle(profile(email));
    expect(refresh).toBeDefined();
    expect(await userBy(email)).toMatchObject({ status: "active", passwordHash: null });
    expect((await request(app).post("/api/v1/auth/login").send({ email, password: PASSWORD })).status).toBe(401);
  });

  it("refuses an address Google hasn't verified", async () => {
    const email = newEmail();
    const { location, refresh } = await signInWithGoogle(profile(email, { emailVerified: false }));
    expect(location).toBe(`${APP}/#signin-error=google_email_unverified`);
    expect(refresh).toBeUndefined();
    expect(await userBy(email)).toBeUndefined();
  });

  it("refuses a second Google account for an address already linked to another", async () => {
    const email = newEmail();
    await signInWithGoogle(profile(email));
    const { location } = await signInWithGoogle(profile(email)); // same address, new subject
    expect(location).toBe(`${APP}/#signin-error=google_account_mismatch`);
  });

  it("refuses a suspended account", async () => {
    const email = newEmail();
    const who = profile(email);
    await signInWithGoogle(who);
    await db.update(users).set({ status: "suspended" }).where(eq(users.email, email));
    const { location, refresh } = await signInWithGoogle(who);
    expect(location).toBe(`${APP}/#signin-error=account_suspended`);
    expect(refresh).toBeUndefined();
  });

  it("refuses a callback whose state isn't this browser's, without asking Google", async () => {
    const before = exchanged.length;
    const wrong = await signInWithGoogle(profile(newEmail()), { state: "x".repeat(43) });
    expect(wrong.location).toBe(`${APP}/#signin-error=google_failed`);
    const noCookie = await signInWithGoogle(profile(newEmail()), { noCookie: true });
    expect(noCookie.location).toBe(`${APP}/#signin-error=google_failed`);
    expect(exchanged.length).toBe(before);
  });

  it("tells the page when the person cancelled at Google", async () => {
    const res = await request(app).get("/api/v1/auth/google/callback?error=access_denied");
    expect(res.headers.location).toBe(`${APP}/#signin-error=google_cancelled`);
  });
});
