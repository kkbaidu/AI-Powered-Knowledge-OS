import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import type { Redis } from "ioredis";
import { DeleteMessageBatchCommand, ReceiveMessageCommand, type SQSClient } from "@aws-sdk/client-sqs";
import { createApp } from "../app.js";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { emailOutbox, emailSuppressions } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { createPostgresPool } from "../infra/postgres.js";
import { testAuthConfig } from "../test/auth.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { assertDatabaseReady, unique } from "../test/integration.js";
import { createMemoryMailer } from "../test/mailer.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { createMemoryStorage } from "../test/storage.js";
import { tenantFixtures } from "../test/tenants.js";
import { receiveEmailEvents } from "./emailEvents.js";
import { deliverDue, queueEmail } from "./outbox.js";
import { recordSuppressions, suppressedAmong } from "./suppressions.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const app = createApp({ storage: createMemoryStorage(), documentQueue: noopDocumentQueue, auth: testAuthConfig, rateLimiter: noopRateLimiter, pgPool: pool, redis });
const { orgOwnedByNewUser, cleanup } = tenantFixtures(db);
const address = () => `${unique("to")}@example.com`;
const soon = () => new Date(Date.now() + 1_000);
const used: string[] = [];
const fresh = () => {
  const a = address();
  used.push(a);
  return a;
};

// A queue holding the given bodies, that records what was deleted.
function fakeSqs(bodies: string[]) {
  const deleted: string[] = [];
  const client = {
    async send(command: unknown) {
      if (command instanceof ReceiveMessageCommand) {
        return { Messages: bodies.splice(0).map((Body, i) => ({ MessageId: `m${i}`, ReceiptHandle: `r${i}`, Body })) };
      }
      if (command instanceof DeleteMessageBatchCommand) {
        deleted.push(...(command.input.Entries ?? []).map((e) => e.ReceiptHandle!));
        return {};
      }
      throw new Error("unexpected command");
    },
  } as unknown as SQSClient;
  return { client, deleted };
}

const permanentBounce = (to: string) =>
  JSON.stringify({
    eventType: "Bounce",
    bounce: { bounceType: "Permanent", bounceSubType: "General", bouncedRecipients: [{ emailAddress: to, diagnosticCode: "550 user unknown" }] },
  });

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
beforeEach(() => db.delete(emailOutbox));
afterAll(async () => {
  if (used.length) await db.delete(emailSuppressions).where(inArray(emailSuppressions.address, used));
  await cleanup();
  await pool.end();
});

describe("bounces and complaints (ADR-054)", () => {
  it("reads SES events from the queue, saves the addresses, and deletes what it read", async () => {
    const bounced = fresh();
    const complained = fresh();
    const { client, deleted } = fakeSqs([
      permanentBounce(bounced.toUpperCase()),
      JSON.stringify({ eventType: "Complaint", complaint: { complaintFeedbackType: "abuse", complainedRecipients: [{ emailAddress: complained }] } }),
      JSON.stringify({ eventType: "Bounce", bounce: { bounceType: "Transient", bouncedRecipients: [{ emailAddress: fresh() }] } }),
      "not json",
    ]);

    expect(await receiveEmailEvents(db, client, "https://sqs.example/q")).toEqual({ received: 4, suppressed: 2 });
    expect(deleted).toEqual(["r0", "r1", "r2", "r3"]);
    const saved = await suppressedAmong(db, [bounced, complained]);
    expect(Object.fromEntries(saved)).toEqual({ [bounced]: "bounce", [complained]: "complaint" });
  });

  it("keeps a message it couldn't save, so it comes back", async () => {
    const { client, deleted } = fakeSqs([permanentBounce(fresh())]);
    const broken = { insert: () => { throw new Error("database away"); } } as unknown as typeof db;
    await expect(receiveEmailEvents(broken, client, "https://sqs.example/q")).rejects.toThrow("database away");
    expect(deleted).toEqual([]);
  });

  it("a complaint outranks a bounce, and the same event twice changes nothing", async () => {
    const a = fresh();
    await recordSuppressions(db, [{ address: a, reason: "complaint", detail: "abuse" }]);
    await recordSuppressions(db, [{ address: a, reason: "bounce", detail: "550" }]);
    await recordSuppressions(db, [{ address: a, reason: "bounce", detail: "550" }, { address: a, reason: "bounce", detail: "550" }]);
    const [row] = await db.select().from(emailSuppressions).where(eq(emailSuppressions.address, a));
    expect(row).toMatchObject({ reason: "complaint", detail: "abuse" });
  });

  it("never hands a suppressed address to the mail service, and says why", async () => {
    const bounced = fresh();
    await recordSuppressions(db, [{ address: bounced, reason: "bounce", detail: null }]);
    const blocked = await queueEmail(db, { organizationId: null, kind: "test", to: bounced, subject: "Hi", text: "link", html: "link" });
    const ok = fresh();
    await queueEmail(db, { organizationId: null, kind: "test", to: ok, subject: "Hi", text: "link", html: "link" });
    const { mailer, sent } = createMemoryMailer();

    expect(await deliverDue(db, mailer, soon())).toEqual({ sent: 1, retrying: 0, failed: 0, suppressed: 1 });
    expect(sent.map((s) => s.to)).toEqual([ok]);
    const [row] = await db.select().from(emailOutbox).where(eq(emailOutbox.id, blocked));
    expect(row).toMatchObject({ status: "failed", lastError: "Not sent: this address bounced", textBody: null });
  });

  it("marks an invitation whose address bounced, so the inviter can check it", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const good = fresh();
    const bad = fresh();
    for (const email of [good, bad]) {
      const res = await request(app)
        .post(`/api/v1/organizations/${orgId}/invitations`)
        .set({ Authorization: `Bearer ${owner.token}` })
        .send({ email, role: "Member" });
      expect(res.status).toBe(201);
    }
    await recordSuppressions(db, [{ address: bad, reason: "bounce", detail: "550" }]);

    const list = await request(app).get(`/api/v1/organizations/${orgId}/invitations`).set({ Authorization: `Bearer ${owner.token}` });
    const by = Object.fromEntries((list.body.data.invitations as { email: string; undeliverable: string | null }[]).map((i) => [i.email, i.undeliverable]));
    expect(by).toEqual({ [good]: null, [bad]: "bounce" });
  });
});
