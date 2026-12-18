import { and, eq, ne } from "drizzle-orm";
import type { DbExecutor } from "../db/client.js";
import { calendarConnections, driveConnections } from "../db/schema/index.js";
import { logger } from "../logger.js";

// Google's revoke ends the whole grant between an account and this OAuth client, not one
// token: every Drive AND Calendar connection made with that Google account stops. So a
// token is revoked only when no connection of either kind still uses the account (ADR-059).
export async function googleAccountInUse(executor: DbExecutor, googleEmail: string): Promise<boolean> {
  // An emptied token belonged to a deleted account: that connection can't use Google.
  const [drive] = await executor
    .select({ id: driveConnections.id })
    .from(driveConnections)
    .where(and(eq(driveConnections.googleEmail, googleEmail), ne(driveConnections.refreshToken, "")))
    .limit(1);
  if (drive) return true;
  const [calendar] = await executor
    .select({ userId: calendarConnections.userId })
    .from(calendarConnections)
    .where(eq(calendarConnections.googleEmail, googleEmail))
    .limit(1);
  return Boolean(calendar);
}

// Tells Google to end the grant, if nothing uses the account any more. Call it after the
// connection is gone from the database. Best effort: it never throws, and it doesn't wait
// for Google, because Atlas has already forgotten the token either way.
export async function revokeIfUnused(
  executor: DbExecutor,
  google: { revoke(refreshToken: string): Promise<void> },
  googleEmail: string,
  refreshToken: string | null,
): Promise<void> {
  if (!refreshToken) return;
  const failed = (err: unknown) => logger.warn({ err }, "Could not revoke a Google token");
  try {
    if (await googleAccountInUse(executor, googleEmail)) return;
    void google.revoke(refreshToken).catch(failed);
  } catch (err) {
    failed(err);
  }
}
