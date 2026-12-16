import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { Redis } from "ioredis";
import { config } from "../config.js";
import { createApp } from "../app.js";
import { createDb } from "../db/client.js";
import { accountTokens, emailOutbox, sessions, users } from "../db/schema/index.js";
import { createPostgresPool } from "../infra/postgres.js";
import { testAuthConfig } from "../test/auth.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { assertDatabaseReady, unique } from "../test/integration.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { createMemoryStorage } from "../test/storage.js";
import { tenantFixtures } from "../test/tenants.js";
import { seedPermissions } from "../db/seed-permissions.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const app = createApp({
  storage: createMemoryStorage(),
  documentQueue: noopDocumentQueue,
  auth: testAuthConfig,
  rateLimiter: noopRateLimiter,
  pgPool: pool,
  redis,
  appUrl: "https://atlas.example.com",
});
const { orgOwnedByNewUser, cleanup } = tenantFixtures(db);

const PASSWORD = "correct-horse-battery";
const NEW_PASSWORD = "a-whole-new-sentence";
const emails: string[] = [];
const newEmail = () => {
  const email = `${unique("vr")}@example.com`;
  emails.push(email);
  return email;
};

const post = (path: string, body: object) => request(app).post(`/api/v1/auth${path}`).send(body);
const register = (email: string, extra: object = {}) => post("/register", { email, password: PASSWORD, ...extra });
const login = (email: string, password = PASSWORD) => post("/login", { email, password });
const statusOf = async (email: string) => (await db.select().from(users).where(eq(users.email, email)))[0]?.status;

// The newest email of one kind to an address, and the token in its link.
async function linkSent(to: string, kind: "verify_email" | "reset_password") {
  const [email] = await db
    .select()
    .from(emailOutbox)
    .where(and(eq(emailOutbox.toAddress, to), eq(emailOutbox.kind, kind)))
    .orderBy(desc(emailOutbox.createdAt));
  if (!email) return null;
  const prefix = kind === "verify_email" ? "verify" : "reset";
  const token = new RegExp(`https://atlas\\.example\\.com/#${prefix}=([\\w-]+)`).exec(email.textBody ?? "")?.[1];
  return { email, token: token! };
}
const sentCount = async (to: string) => (await db.select().from(emailOutbox).where(eq(emailOutbox.toAddress, to))).length;

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  if (emails.length > 0) {
    await db.delete(emailOutbox).where(inArray(emailOutbox.toAddress, emails));
    await db.delete(users).where(inArray(users.email, emails));
  }
  await cleanup();
  await pool.end();
});

describe("confirming an email address", () => {
  it("emails a link at sign-up; the account can't sign in until it's used, and the link signs in", async () => {
    const email = newEmail();
    expect((await register(email)).body.data.verificationRequired).toBe(true);

    const sent = await linkSent(email, "verify_email");
    expect(sent!.email.subject).toBe("Confirm your email for Atlas");
    expect((await login(email)).body.error.code).toBe("EMAIL_NOT_VERIFIED");

    const res = await post("/verify-email", { token: sent!.token });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["set-cookie"]?.[0]).toMatch(/^refresh_token=/);
    expect(res.body.data).toMatchObject({ user: { email, status: "active" }, accessToken: expect.any(String) });
    expect(await statusOf(email)).toBe("active");
    expect((await login(email)).status).toBe(200);
  });

  it("works once, and answers the same for used, unknown and expired links", async () => {
    const email = newEmail();
    await register(email);
    const { token } = (await linkSent(email, "verify_email"))!;
    expect((await post("/verify-email", { token })).status).toBe(200);

    for (const t of [token, "not-a-token"]) {
      const res = await post("/verify-email", { token: t });
      expect([res.status, res.body.error.code]).toEqual([404, "LINK_INVALID"]);
    }

    const other = newEmail();
    await register(other);
    const expired = (await linkSent(other, "verify_email"))!.token;
    const [user] = await db.select().from(users).where(eq(users.email, other));
    await db.update(accountTokens).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(accountTokens.userId, user!.id));
    expect((await post("/verify-email", { token: expired })).body.error.code).toBe("LINK_INVALID");
    expect(await statusOf(other)).toBe("pending_verification");
  });

  it("sends a new link on request, which replaces the old one, and says nothing about the address", async () => {
    const email = newEmail();
    await register(email);
    const first = (await linkSent(email, "verify_email"))!.token;

    expect((await post("/verify-email/resend", { email })).status).toBe(202);
    const second = (await linkSent(email, "verify_email"))!.token;
    expect(second).not.toBe(first);
    expect((await post("/verify-email", { token: first })).body.error.code).toBe("LINK_INVALID");
    expect((await post("/verify-email", { token: second })).status).toBe(200);

    // Confirmed already, or no account at all: the same 202, and nothing sent.
    const before = await sentCount(email);
    expect((await post("/verify-email/resend", { email })).status).toBe(202);
    expect(await sentCount(email)).toBe(before);
    const nobody = newEmail();
    expect((await post("/verify-email/resend", { email: nobody })).status).toBe(202);
    expect(await sentCount(nobody)).toBe(0);
  });

  it("skips the email for someone signing up from an invitation to that same address", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const email = newEmail();
    const invite = await request(app)
      .post(`/api/v1/organizations/${orgId}/invitations`)
      .set("Authorization", `Bearer ${owner.token}`)
      .send({ email, role: "Member" });
    const invitationToken = invite.body.data.token as string;

    const res = await register(email, { invitationToken });
    expect(res.body.data).toMatchObject({ verificationRequired: false, user: { status: "active" } });
    expect(await linkSent(email, "verify_email")).toBeNull();
    expect((await login(email)).status).toBe(200);

    // An invitation for someone else proves nothing about this address.
    const stranger = newEmail();
    expect((await register(stranger, { invitationToken })).body.data.verificationRequired).toBe(true);
  });
});

describe("resetting a password", () => {
  async function activeUser() {
    const email = newEmail();
    await register(email);
    await post("/verify-email", { token: (await linkSent(email, "verify_email"))!.token });
    return email;
  }

  it("emails a link; the new password works, the old one doesn't, other sessions end, and it signs in", async () => {
    const email = await activeUser();
    expect((await login(email)).status).toBe(200);
    const [user] = await db.select().from(users).where(eq(users.email, email));

    expect((await post("/password-reset", { email })).status).toBe(202);
    const sent = (await linkSent(email, "reset_password"))!;
    expect(sent.email.subject).toBe("Reset your Atlas password");

    const res = await post("/password-reset/confirm", { token: sent.token, password: NEW_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.headers["set-cookie"]?.[0]).toMatch(/^refresh_token=/);

    const live = await db.select().from(sessions).where(and(eq(sessions.userId, user!.id), eq(sessions.revoked, false)));
    expect(live).toHaveLength(1); // only the one the reset just started
    expect((await login(email)).status).toBe(401);
    expect((await login(email, NEW_PASSWORD)).status).toBe(200);

    expect((await post("/password-reset/confirm", { token: sent.token, password: PASSWORD })).body.error.code).toBe("LINK_INVALID");
  });

  it("answers 202 for an address with no account, and sends nothing", async () => {
    const nobody = newEmail();
    expect((await post("/password-reset", { email: nobody })).status).toBe(202);
    expect(await sentCount(nobody)).toBe(0);
  });

  it("also confirms an address that was never confirmed: the link came through its inbox", async () => {
    const email = newEmail();
    await register(email);
    await post("/password-reset", { email });
    const { token } = (await linkSent(email, "reset_password"))!;
    expect((await post("/password-reset/confirm", { token, password: NEW_PASSWORD })).status).toBe(200);
    expect(await statusOf(email)).toBe("active");
  });

  it("won't take a verification link as a reset link, or a short password", async () => {
    const email = newEmail();
    await register(email);
    const { token } = (await linkSent(email, "verify_email"))!;
    expect((await post("/password-reset/confirm", { token, password: NEW_PASSWORD })).body.error.code).toBe("LINK_INVALID");
    expect((await post("/password-reset/confirm", { token, password: "short" })).status).toBe(422);
  });
});
