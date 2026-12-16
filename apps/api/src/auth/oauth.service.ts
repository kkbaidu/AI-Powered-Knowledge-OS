import { and, eq } from "drizzle-orm";
import { recordAudit } from "../audit/audit.js";
import type { Config } from "../config.js";
import type { DbExecutor, Transaction } from "../db/client.js";
import { oauthIdentities, users } from "../db/schema/index.js";
import { PermissionError } from "../types/errors.js";
import { startSession, type LoginContext, type LoginResult } from "./auth.service.js";
import type { ExternalProfile } from "./google.js";
import { findUserByEmail, findUserById, insertUserIfEmailFree, type User } from "./users.repository.js";

type Provider = (typeof oauthIdentities.$inferSelect)["provider"];

// Signs in the person a provider vouched for (ADR-039), in this order:
//  1. Someone who signed in this way before: found by the provider's subject.
//  2. An Atlas account with the same, provider-verified address: linked to it.
//  3. Nobody: a new account, already confirmed, with no password.
export async function signInWithProvider(
  db: DbExecutor,
  provider: Provider,
  profile: ExternalProfile,
  context: LoginContext,
  settings: Config["auth"],
): Promise<LoginResult> {
  // An unverified address proves nothing, so it may neither link nor claim one.
  if (!profile.emailVerified) {
    throw new PermissionError("Your Google account's email is not verified", "OAUTH_EMAIL_UNVERIFIED");
  }

  const user = await db.transaction(async (tx): Promise<User> => {
    const [known] = await tx
      .select({ userId: oauthIdentities.userId })
      .from(oauthIdentities)
      .where(and(eq(oauthIdentities.provider, provider), eq(oauthIdentities.subject, profile.subject)));
    if (known) return (await findUserById(tx, known.userId))!;

    const existing = await findUserByEmail(tx, profile.email);
    if (existing) return link(tx, existing, provider, profile);

    // Two first sign-ins at once: the loser finds the winner's account on the retry.
    const created = await insertUserIfEmailFree(tx, {
      email: profile.email,
      passwordHash: null,
      displayName: profile.name,
      status: "active",
    });
    if (!created) throw new PermissionError("Try signing in again", "OAUTH_RETRY");
    await tx.insert(oauthIdentities).values({ userId: created.id, provider, subject: profile.subject, email: profile.email });
    await recordAudit(tx, {
      organizationId: null,
      actorId: created.id,
      action: "auth.oauth_linked",
      target: { type: "user", id: created.id },
      metadata: { provider, created: true },
    });
    return created;
  });

  if (user.status === "suspended") throw new PermissionError("This account is suspended", "ACCOUNT_SUSPENDED");
  return startSession(db, user, context, settings);
}

async function link(tx: Transaction, user: User, provider: Provider, profile: ExternalProfile): Promise<User> {
  // Already linked to a different account at this provider: an address that moved to
  // someone else (a reused work address, say). Linking would hand them the account.
  const [other] = await tx
    .select({ subject: oauthIdentities.subject })
    .from(oauthIdentities)
    .where(and(eq(oauthIdentities.userId, user.id), eq(oauthIdentities.provider, provider)));
  if (other) {
    throw new PermissionError("This email's Atlas account is linked to a different Google account", "OAUTH_ACCOUNT_MISMATCH");
  }

  // An unconfirmed account's password was set by whoever signed up, never proven to be
  // the inbox's owner. If it stayed, someone could sign up with your address first and
  // keep a way into the account you then confirm through Google. So it goes.
  const pending = user.status === "pending_verification";
  if (pending) {
    await tx.update(users).set({ status: "active", passwordHash: null }).where(eq(users.id, user.id));
  }
  await tx.insert(oauthIdentities).values({ userId: user.id, provider, subject: profile.subject, email: profile.email });
  await recordAudit(tx, {
    organizationId: null,
    actorId: user.id,
    action: "auth.oauth_linked",
    target: { type: "user", id: user.id },
    metadata: { provider, created: false, passwordCleared: pending },
  });
  return pending ? { ...user, status: "active", passwordHash: null } : user;
}
