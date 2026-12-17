import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { emailOutbox } from "../db/schema/index.js";
import { createPostgresPool } from "../infra/postgres.js";
import { createMemoryMailer } from "../test/mailer.js";
import { assertDatabaseReady, unique } from "../test/integration.js";
import { CLAIM_MS, MAX_ATTEMPTS, claimDue, deliverDue, queueEmail, retryDelayMs } from "./outbox.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);

beforeAll(() => assertDatabaseReady(pool));
// deliverDue takes every due email, so each test starts from an empty outbox.
beforeEach(() => db.delete(emailOutbox));
afterAll(() => pool.end());

const queue = (to = `${unique("to")}@example.com`) =>
  queueEmail(db, { organizationId: null, kind: "test", to, subject: "Hello", text: "secret link", html: "<p>secret link</p>" });
// "Now" for the tests, a second ahead. A queued email's next_attempt_at comes from Postgres's
// now(), with microseconds; Date has only milliseconds. Inserted and read in the same
// millisecond, the row would be a few microseconds in the test's future, and not yet due.
const soon = () => new Date(Date.now() + 1_000);
const rowOf = async (id: string) => (await db.select().from(emailOutbox).where(eq(emailOutbox.id, id)))[0]!;

describe("email outbox", () => {
  it("sends a queued email once, then keeps who and when but not the body", async () => {
    const id = await queue("ada@example.com");
    const { mailer, sent } = createMemoryMailer();

    expect(await deliverDue(db, mailer, soon())).toEqual({ sent: 1, retrying: 0, failed: 0, suppressed: 0 });
    expect(sent).toEqual([{ to: "ada@example.com", subject: "Hello", text: "secret link", html: "<p>secret link</p>" }]);
    expect(await rowOf(id)).toMatchObject({ status: "sent", attempts: 1, textBody: null, htmlBody: null, sentAt: expect.any(Date) });

    expect(await deliverDue(db, mailer, soon())).toEqual({ sent: 0, retrying: 0, failed: 0, suppressed: 0 });
    expect(sent).toHaveLength(1);
  });

  it("retries after a backoff when the mail server fails, and sends when it is back", async () => {
    const id = await queue();
    const { mailer, sent, failNext } = createMemoryMailer();
    const now = soon();

    failNext();
    expect(await deliverDue(db, mailer, now)).toEqual({ sent: 0, retrying: 1, failed: 0, suppressed: 0 });
    const waiting = await rowOf(id);
    expect(waiting).toMatchObject({ status: "pending", attempts: 1, lastError: "Connection refused", textBody: "secret link" });
    expect(waiting.nextAttemptAt.getTime()).toBe(now.getTime() + retryDelayMs(1));

    // Not due yet: nothing happens.
    expect(await deliverDue(db, mailer, now)).toEqual({ sent: 0, retrying: 0, failed: 0, suppressed: 0 });
    expect(await deliverDue(db, mailer, new Date(now.getTime() + retryDelayMs(1)))).toMatchObject({ sent: 1 });
    expect(sent).toHaveLength(1);
  });

  it("gives up after the last attempt, and clears the body then too", async () => {
    const id = await queue();
    const { mailer, failNext } = createMemoryMailer();
    failNext(MAX_ATTEMPTS);

    let at = soon().getTime();
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      await deliverDue(db, mailer, new Date(at));
      at += retryDelayMs(attempt);
    }
    expect(await rowOf(id)).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS, textBody: null, htmlBody: null });
  });

  it("never gives the same email to two workers claiming at once", async () => {
    const ids = await Promise.all(Array.from({ length: 15 }, () => queue()));
    const now = soon();

    const [a, b] = await Promise.all([claimDue(db, now), claimDue(db, now)]);
    const claimed = [...a, ...b].map((e) => e.id);
    expect(new Set(claimed).size).toBe(claimed.length);
    expect(claimed.length).toBeLessThanOrEqual(ids.length);
  });

  it("sends again an email whose worker died while sending, once its claim runs out", async () => {
    const id = await queue();
    const now = soon();
    await claimDue(db, now); // a worker took it and was never heard from again

    const { mailer, sent } = createMemoryMailer();
    expect(await deliverDue(db, mailer, now)).toMatchObject({ sent: 0 });
    expect(await deliverDue(db, mailer, new Date(now.getTime() + CLAIM_MS))).toMatchObject({ sent: 1 });
    expect(sent).toHaveLength(1);
    expect((await rowOf(id)).attempts).toBe(2);
  });
});
