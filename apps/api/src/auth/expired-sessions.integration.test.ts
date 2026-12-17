import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { sessions, users } from "../db/schema/index.js";
import { createPostgresPool } from "../infra/postgres.js";
import { assertDatabaseReady, unique } from "../test/integration.js";
import { deleteExpiredSessions } from "./sessions.repository.js";
import { generateRefreshToken, hashRefreshToken } from "./tokens.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const userIds: string[] = [];

beforeAll(async () => {
  await assertDatabaseReady(pool);
});
afterAll(async () => {
  await db.delete(users).where(inArray(users.id, userIds));
  await pool.end();
});

describe("deleting expired sessions", () => {
  it("removes sessions past their expiry, and keeps live ones", async () => {
    const [user] = await db.insert(users).values({ email: `${unique("sessions")}@example.com`, status: "active" }).returning();
    userIds.push(user!.id);
    const now = new Date();
    const session = (expiresAt: Date, revoked = false) => ({
      userId: user!.id,
      refreshTokenHash: hashRefreshToken(generateRefreshToken()),
      ipAddress: "192.0.2.1",
      deviceInfo: "test",
      revoked,
      expiresAt,
    });
    await db.insert(sessions).values([
      session(new Date(now.getTime() - 1_000)), // expired
      session(new Date(now.getTime() - 1_000), true), // revoked and expired
      session(new Date(now.getTime() + 86_400_000)), // live
      session(new Date(now.getTime() + 86_400_000), true), // revoked, not yet expired
    ]);

    expect(await deleteExpiredSessions(db, now)).toBeGreaterThanOrEqual(2);

    const left = await db.select().from(sessions).where(eq(sessions.userId, user!.id));
    expect(left).toHaveLength(2);
    expect(left.every((s) => s.expiresAt > now)).toBe(true);
  });
});
