import { and, eq, gt } from "drizzle-orm";
import type { DbExecutor } from "../db/client.js";
import { accountTokens } from "../db/schema/index.js";
import { generateRefreshToken, hashRefreshToken } from "./tokens.js";

// One-time links by email (ADR-038): the same kind of secret as a refresh token, 256
// random bits stored only as a hash.
export type AccountTokenPurpose = (typeof accountTokens.$inferSelect)["purpose"];

export const ACCOUNT_TOKEN_TTL_MS: Record<AccountTokenPurpose, number> = {
  verify_email: 24 * 60 * 60_000,
  // Short: a reset link in an inbox is a password waiting to be set by whoever reads it.
  reset_password: 30 * 60_000,
};

// A new link replaces the person's earlier one of the same kind, so only the latest email works.
export async function issueAccountToken(executor: DbExecutor, userId: string, purpose: AccountTokenPurpose): Promise<string> {
  const token = generateRefreshToken();
  await executor.delete(accountTokens).where(and(eq(accountTokens.userId, userId), eq(accountTokens.purpose, purpose)));
  await executor.insert(accountTokens).values({
    userId,
    purpose,
    tokenHash: hashRefreshToken(token),
    expiresAt: new Date(Date.now() + ACCOUNT_TOKEN_TTL_MS[purpose]),
  });
  return token;
}

// Single use, in one statement: only one request can delete the row and get it back.
// Returns the user it was for, or null for unknown, used, expired or the wrong kind.
export async function consumeAccountToken(
  executor: DbExecutor,
  token: string,
  purpose: AccountTokenPurpose,
  now = new Date(),
): Promise<string | null> {
  const [row] = await executor
    .delete(accountTokens)
    .where(
      and(
        eq(accountTokens.tokenHash, hashRefreshToken(token)),
        eq(accountTokens.purpose, purpose),
        gt(accountTokens.expiresAt, now),
      ),
    )
    .returning({ userId: accountTokens.userId });
  return row?.userId ?? null;
}

// The links in the emails. The token goes after "#", like an invitation's (ADR-036).
export const verifyEmailUrl = (appUrl: string, token: string) => `${appUrl}/#verify=${token}`;
export const resetPasswordUrl = (appUrl: string, token: string) => `${appUrl}/#reset=${token}`;
