import { recordAudit } from "../audit/audit.js";
import { isIP } from "node:net";
import type { Config } from "../config.js";
import type { Database, DbExecutor } from "../db/client.js";
import { AuthError, BusinessRuleError, NotFoundError, PermissionError } from "../types/errors.js";
import { queueEmail } from "../email/outbox.js";
import { passwordResetEmail, verificationEmail } from "../email/templates.js";
import { findInvitationByTokenHash } from "../organizations/invitations.repository.js";
import { consumeAccountToken, issueAccountToken, resetPasswordUrl, verifyEmailUrl } from "./accountTokens.js";
import { signAccessToken } from "./accessTokens.js";
import type { LoginInput, RegisterInput } from "./auth.schemas.js";
import { hashPassword, needsRehash, verifyPassword } from "./passwords.js";
import { logger } from "../logger.js";
import {
  findSessionByPreviousHash,
  insertSession,
  revokeAllUserSessions,
  revokeSession,
  revokeSessionByTokenHash,
  rotateSession,
} from "./sessions.repository.js";
import { generateRefreshToken, hashRefreshToken } from "./tokens.js";
import {
  findUserByEmail,
  findUserById,
  insertUserIfEmailFree,
  updatePasswordHash,
  updateUserStatus,
  type User,
} from "./users.repository.js";

// What may leave the service. password_hash is deliberately not part of this type,
// so a handler cannot serialise it by accident.
export interface PublicUser {
  id: string;
  email: string;
  displayName: string | null;
  status: User["status"];
  createdAt: Date;
  // Signs in with an email and a secret of its own (else Google only). Decides what confirms
  // deleting the account (ADR-051). Not named after the secret: responses never mention it.
  emailSignIn: boolean;
}

export function toPublicUser(user: User): PublicUser {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    status: user.status,
    createdAt: user.createdAt,
    emailSignIn: user.passwordHash !== null,
  };
}

export interface Registered {
  user: PublicUser;
  // True when a link was emailed and the account waits for it (ADR-038).
  verificationRequired: boolean;
}

export async function registerUser(db: DbExecutor, input: RegisterInput, appUrl: string): Promise<Registered> {
  // Hash before touching the database: no connection is held during the ~50ms of
  // CPU work, and a duplicate email costs about the same as a success.
  const passwordHash = await hashPassword(input.password);

  return db.transaction(async (tx) => {
    // Signing up from an invitation link: the link was emailed to this address, so
    // holding it already proves the inbox. No second email.
    const invitation = input.invitationToken
      ? await findInvitationByTokenHash(tx, hashRefreshToken(input.invitationToken))
      : null;
    const proven = !!invitation && invitation.expiresAt > new Date() && invitation.email === input.email;

    const user = await insertUserIfEmailFree(tx, {
      email: input.email,
      passwordHash,
      displayName: input.displayName ?? null,
      status: proven ? "active" : "pending_verification",
    });

    // 409: the request is valid but conflicts with existing state. This tells a caller
    // which emails are registered (user enumeration). Accepted trade-off for a usable
    // sign-up form; the mitigation is rate limiting on this route. See ADR-006.
    if (!user) {
      throw new BusinessRuleError(
        "An account with this email already exists",
        "EMAIL_ALREADY_REGISTERED",
      );
    }

    // In the same transaction, as with invitations: no account without its email.
    if (!proven) await queueVerification(tx, user, appUrl);
    return { user: toPublicUser(user), verificationRequired: !proven };
  });
}

async function queueVerification(tx: DbExecutor, user: User, appUrl: string) {
  const token = await issueAccountToken(tx, user.id, "verify_email");
  await queueEmail(tx, {
    organizationId: null,
    kind: "verify_email",
    to: user.email,
    ...verificationEmail({ name: user.displayName, url: verifyEmailUrl(appUrl, token) }),
  });
}

// One answer for an unknown, used, expired or replaced link.
const linkInvalid = () => new NotFoundError("This link no longer works", "LINK_INVALID");

// The link from the verification email: marks the address as confirmed and signs in.
export async function verifyEmail(
  db: DbExecutor,
  token: string,
  context: LoginContext,
  settings: Config["auth"],
): Promise<LoginResult> {
  const user = await db.transaction(async (tx) => {
    const userId = await consumeAccountToken(tx, token, "verify_email");
    const found = userId ? await findUserById(tx, userId) : null;
    if (!found) throw linkInvalid();
    if (found.status === "suspended") throw new PermissionError("This account is suspended", "ACCOUNT_SUSPENDED");
    if (found.status === "pending_verification") {
      await updateUserStatus(tx, found.id, "active");
      await recordAudit(tx, {
        organizationId: null,
        actorId: found.id,
        action: "auth.email_verified",
        target: { type: "user", id: found.id },
      });
    }
    return { ...found, status: "active" as const };
  });
  return startSession(db, user, context, settings);
}

// "Send it again". Says nothing about whether the address has an account, or whether it
// was already confirmed: the route answers 202 either way.
export async function resendVerification(db: Database, email: string, appUrl: string): Promise<void> {
  const user = await findUserByEmail(db, email);
  if (user?.status !== "pending_verification") return;
  await db.transaction((tx) => queueVerification(tx, user, appUrl));
}

// "Forgot your password". Also answers the same for every address (202).
export async function requestPasswordReset(db: Database, email: string, appUrl: string): Promise<void> {
  const user = await findUserByEmail(db, email);
  if (!user || user.status === "suspended") return;
  await db.transaction(async (tx) => {
    const token = await issueAccountToken(tx, user.id, "reset_password");
    await queueEmail(tx, {
      organizationId: null,
      kind: "reset_password",
      to: user.email,
      ...passwordResetEmail({ url: resetPasswordUrl(appUrl, token) }),
    });
    await recordAudit(tx, {
      organizationId: null,
      actorId: null, // whoever asked is not known to be the owner
      action: "auth.password_reset_requested",
      target: { type: "user", id: user.id },
    });
  });
}

// The link from the reset email: a new password, every other session ended, and a new
// one here. It also confirms the address: the link came through its inbox.
export async function resetPassword(
  db: DbExecutor,
  token: string,
  password: string,
  context: LoginContext,
  settings: Config["auth"],
): Promise<LoginResult> {
  const passwordHash = await hashPassword(password); // before the transaction, as in sign-up
  const user = await db.transaction(async (tx) => {
    const userId = await consumeAccountToken(tx, token, "reset_password");
    const found = userId ? await findUserById(tx, userId) : null;
    if (!found) throw linkInvalid();
    if (found.status === "suspended") throw new PermissionError("This account is suspended", "ACCOUNT_SUSPENDED");
    await updatePasswordHash(tx, found.id, passwordHash);
    if (found.status === "pending_verification") await updateUserStatus(tx, found.id, "active");
    const revoked = await revokeAllUserSessions(tx, found.id);
    await recordAudit(tx, {
      organizationId: null,
      actorId: found.id,
      action: "auth.password_reset",
      target: { type: "user", id: found.id },
      metadata: { sessionsEnded: revoked },
    });
    return { ...found, status: "active" as const };
  });
  return startSession(db, user, context, settings);
}

export interface LoginContext {
  userAgent?: string | undefined;
  ipAddress?: string | undefined;
}

export interface LoginResult {
  user: PublicUser;
  accessToken: string;
  // Goes into an HttpOnly cookie only; the route must never put it in the JSON body.
  refreshToken: string;
  // Access token lifetime in seconds, so the client knows when to refresh.
  expiresIn: number;
}

const MAX_DEVICE_INFO_LENGTH = 255;

export async function loginUser(
  db: DbExecutor,
  input: LoginInput,
  context: LoginContext,
  settings: Config["auth"],
): Promise<LoginResult> {
  const user = await findUserByEmail(db, input.email);

  // Always verify, even for an unknown user (against a dummy hash), so the response
  // time does not reveal whether the email is registered.
  const passwordOk = await verifyPassword(user?.passwordHash, input.password);

  // One message, one code, for "no such user" and "wrong password" (and for an
  // OAuth-only user with no password): the caller learns nothing about which it was.
  // An address with no account is not recorded: it belongs to nobody's history, and what
  // people type there is sometimes their password. Logs and rate limits still see it.
  if (!user) throw new AuthError("Invalid email or password", "INVALID_CREDENTIALS");

  // Recorded on the account it was aimed at, with nobody as the actor: whoever tried is
  // not known to be its owner.
  const failed = (reason: string) =>
    db.transaction((tx) =>
      recordAudit(tx, {
        organizationId: null,
        actorId: null,
        action: "auth.sign_in_failed",
        target: { type: "user", id: user.id },
        metadata: { reason },
      }),
    );
  if (!passwordOk) {
    await failed("wrong_password");
    throw new AuthError("Invalid email or password", "INVALID_CREDENTIALS");
  }

  // Status is checked only AFTER the password is proven right, so these messages
  // are shown to the account owner and cannot be used to probe for accounts.
  if (user.status === "suspended") {
    await failed("suspended");
    throw new PermissionError("This account is suspended", "ACCOUNT_SUSPENDED");
  }
  if (user.status === "pending_verification") {
    await failed("email_not_verified");
    throw new PermissionError("Verify your email before signing in", "EMAIL_NOT_VERIFIED");
  }

  const result = await startSession(db, user, context, settings);

  // We hold the plaintext only now, so this is the one chance to upgrade an old hash.
  if (user.passwordHash && needsRehash(user.passwordHash)) {
    await updatePasswordHash(db, user.id, await hashPassword(input.password));
  }
  return result;
}

// A new session for someone who has just proven who they are: with their password, or
// with a link from their inbox (verifying their email, resetting their password).
export async function startSession(
  db: DbExecutor,
  user: User,
  context: LoginContext,
  settings: Config["auth"],
): Promise<LoginResult> {
  const refreshToken = generateRefreshToken();
  const now = new Date();
  const session = await db.transaction(async (tx) => {
    const created = await insertSession(tx, {
      userId: user.id,
      refreshTokenHash: hashRefreshToken(refreshToken), // the raw token is never stored
      deviceInfo: context.userAgent?.slice(0, MAX_DEVICE_INFO_LENGTH) ?? null,
      // Guard the inet column: only store something Postgres will accept.
      ipAddress: context.ipAddress && isIP(context.ipAddress) ? context.ipAddress : null,
      expiresAt: new Date(now.getTime() + settings.refreshTokenTtlSeconds * 1000),
      lastUsedAt: now,
    });
    await recordAudit(tx, {
      organizationId: null,
      actorId: user.id,
      action: "auth.signed_in",
      target: { type: "user", id: user.id },
      metadata: { sessionId: created.id },
    });
    return created;
  });

  const accessToken = await signAccessToken(
    { userId: user.id, sessionId: session.id },
    settings,
  );

  return {
    user: toPublicUser(user),
    accessToken,
    refreshToken,
    expiresIn: settings.accessTokenTtlSeconds,
  };
}

// Same shape as a login: a new access token and a new refresh token for the same session.
export type RefreshResult = LoginResult;

// Rotation with reuse detection (diagram 3 in docs/architecture).
//
//   presented token == session's CURRENT hash   -> rotate: issue a new pair
//   presented token == session's PREVIOUS hash  -> it was already used:
//        just rotated (< grace)  -> reject, keep the session (two tabs, a retry)
//        rotated longer ago      -> assume theft: revoke the whole session
//   anything else                               -> reject
//
// Why revoking the session is right: whoever holds the old token is either the thief or
// the real user, and we cannot tell which. Killing the session forces a fresh login (the
// real user has the password, the thief does not) and invalidates the newest token the
// other party is holding. Known limit: only ONE previous hash is stored, so a token two
// rotations old matches nothing and is rejected without a revoke.
export async function refreshSession(
  db: DbExecutor,
  presentedToken: string,
  settings: Config["auth"],
): Promise<RefreshResult> {
  const presentedHash = hashRefreshToken(presentedToken);
  const newToken = generateRefreshToken();
  const now = new Date();

  const session = await rotateSession(db, {
    currentHash: presentedHash,
    newHash: hashRefreshToken(newToken),
    now,
    // Sliding expiry: an active session keeps living; one idle for the full TTL dies.
    expiresAt: new Date(now.getTime() + settings.refreshTokenTtlSeconds * 1000),
  });

  // Declared Promise<never>: it always throws, so nothing below runs for a failed rotation.
  if (!session) return rejectUnrotatableToken(db, presentedHash, settings);

  // The session is valid, but the account may have been suspended since login.
  // Checked after rotation (rotation is the atomic claim); a blocked user loses the session.
  const user = await findUserById(db, session.userId);
  if (!user || user.status !== "active") {
    await revokeSession(db, session.id);
    throw new PermissionError("This account is not active", "ACCOUNT_SUSPENDED");
  }

  return {
    user: toPublicUser(user),
    accessToken: await signAccessToken({ userId: user.id, sessionId: session.id }, settings),
    refreshToken: newToken,
    expiresIn: settings.accessTokenTtlSeconds,
  };
}

async function rejectUnrotatableToken(db: DbExecutor, presentedHash: string, settings: Config["auth"]): Promise<never> {
  const replayed = await findSessionByPreviousHash(db, presentedHash);
  // The time now, not when this request started: of two simultaneous refreshes, the loser
  // may have started a few milliseconds before the winner, and measuring from its start
  // made the token's age negative, so it always looked "just rotated", whatever the grace
  // period. Read after the winner's rotation is visible, this is never earlier than it.
  const now = new Date();

  // Unknown token, or its session is already revoked or expired: nothing to protect.
  if (!replayed || replayed.revoked || replayed.expiresAt <= now) {
    throw new AuthError("Invalid refresh token", "INVALID_REFRESH_TOKEN");
  }

  // last_used_at is set on every rotation, so it is when this token was replaced.
  const rotatedAt = replayed.lastUsedAt ?? replayed.createdAt;
  const ageSeconds = (now.getTime() - rotatedAt.getTime()) / 1000;

  if (ageSeconds < settings.refreshReuseGraceSeconds) {
    // Almost certainly a concurrent request (two tabs sharing one cookie jar). The
    // winning request's response is delivering the new cookie, so the caller just retries
    // and succeeds. We do not revoke, and we hand out nothing, so a thief replaying inside
    // the window gains nothing. The route must NOT clear the cookie on this code.
    // Limit: if the winner's RESPONSE was lost (client still holds the old token), a
    // retry after the grace period is indistinguishable from theft and ends the session.
    throw new AuthError("Refresh token was just rotated, retry", "REFRESH_TOKEN_ROTATED");
  }

  await revokeSession(db, replayed.id);
  logger.warn(
    { userId: replayed.userId, sessionId: replayed.id, ageSeconds: Math.round(ageSeconds) },
    "Refresh token reuse detected, session revoked",
  );
  throw new AuthError("Refresh token reuse detected", "REFRESH_TOKEN_REUSED");
}

// Ends the session the presented refresh token belongs to. Deliberately forgiving: no
// token, an unknown token and an already-ended session all succeed quietly. The goal
// state is "this token no longer works", and it already holds, so there is nothing to
// report and nothing to learn about which tokens exist. This also makes the call safe
// to retry. Returns the revoked session id (for logging) or null.
//
// Note what this does NOT do: the access token already issued stays valid until it
// expires (at most ACCESS_TOKEN_TTL), because verifying it never touches the database.
export async function logoutSession(
  db: DbExecutor,
  presentedToken: string | undefined,
): Promise<string | null> {
  if (!presentedToken) return null;
  return revokeSessionByTokenHash(db, hashRefreshToken(presentedToken));
}

// Ends every session of the user, on every device. Returns how many were live.
export function logoutEverywhere(db: DbExecutor, userId: string): Promise<number> {
  return db.transaction(async (tx) => {
    const revoked = await revokeAllUserSessions(tx, userId);
    await recordAudit(tx, {
      organizationId: null,
      actorId: userId,
      action: "auth.signed_out_everywhere",
      target: { type: "user", id: userId },
      metadata: { sessions: revoked },
    });
    return revoked;
  });
}

// The current user for GET /auth/me. Reads the database (so profile changes show up at
// once) and enforces status, which the stateless token check alone cannot.
export async function getCurrentUser(db: DbExecutor, userId: string): Promise<PublicUser> {
  const user = await findUserById(db, userId);
  // A valid token for a user that no longer exists (deleted since login).
  if (!user) throw new AuthError("Session is no longer valid", "SESSION_REVOKED");
  if (user.status !== "active") {
    throw new PermissionError("This account is not active", "ACCOUNT_SUSPENDED");
  }
  return toPublicUser(user);
}
