import { Router, type Response } from "express";
import type { Config } from "../../config.js";
import type { Database } from "../../db/client.js";
import type { RateLimiter } from "../../infra/rateLimiter.js";
import { authRateLimitRules, DEFAULT_AUTH_RATE_LIMITS, type AuthRateLimits } from "../../auth/rateLimitPolicy.js";
import { emailBody, linkTokenBody, loginBody, registerBody, resetPasswordBody } from "../../auth/auth.schemas.js";
import {
  getCurrentUser,
  loginUser,
  logoutEverywhere,
  logoutSession,
  refreshSession,
  registerUser,
  requestPasswordReset,
  resendVerification,
  resetPassword,
  verifyEmail,
  type LoginResult,
} from "../../auth/auth.service.js";
import { clearRefreshCookie, readCookie, REFRESH_COOKIE_NAME, setRefreshCookie } from "../../auth/cookies.js";
import { AppError, AuthError } from "../../types/errors.js";
import { rateLimit, resetRateLimit } from "../middleware/rateLimit.js";
import { getAuth, requireAuth } from "../middleware/requireAuth.js";
import { validate, type Validated } from "../middleware/validate.js";

export interface AuthRouterDeps {
  db: Database;
  auth: Config["auth"];
  rateLimiter: RateLimiter;
  appUrl: string;
  rateLimits?: AuthRateLimits;
}

export function authRouter({
  db,
  auth,
  rateLimiter,
  appUrl,
  rateLimits = DEFAULT_AUTH_RATE_LIMITS,
}: AuthRouterDeps): Router {
  const router = Router();
  const limits = authRateLimitRules(rateLimits);

  // Responses here carry tokens or credentials: no browser, proxy or CDN may cache them.
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  // Express 5 forwards a rejected promise from an async handler to the error handler,
  // so no try/catch or wrapper is needed here (see ADR-003).
  //
  // Rate limits run AFTER validation (the per-email key needs the normalised email) and
  // BEFORE any password work, so a throttled caller costs us a Redis call, not an Argon2
  // hash. Counting is atomic with the check, so parallel guesses cannot all slip through.
  router.post(
    "/register",
    validate({ body: registerBody }),
    rateLimit(rateLimiter, [limits.register]),
    async (_req, res) => {
      const { body } = res.locals.validated as Validated<{ body: typeof registerBody }>;
      const data = await registerUser(db, body, appUrl);
      res.status(201).json({ success: true, data });
    },
  );

  // The refresh token in the cookie, the access token in the body: as for login.
  const signedIn = (res: Response, result: LoginResult) => {
    setRefreshCookie(res, result.refreshToken, auth);
    res.status(200).json({
      success: true,
      data: { user: result.user, accessToken: result.accessToken, expiresIn: result.expiresIn },
    });
  };

  // From the verification email. Signs in: the link proves the inbox (ADR-038). No rate
  // limit: a token is 256 random bits, so there is nothing to guess.
  router.post("/verify-email", validate({ body: linkTokenBody }), async (req, res) => {
    const { body } = res.locals.validated as Validated<{ body: typeof linkTokenBody }>;
    signedIn(res, await verifyEmail(db, body.token, { userAgent: req.get("user-agent"), ipAddress: req.ip }, auth));
  });

  // 202 for every address: whether it has an account, or is already confirmed, is not said.
  router.post(
    "/verify-email/resend",
    validate({ body: emailBody }),
    rateLimit(rateLimiter, [limits.emailPerIp, limits.emailPerIpAndEmail]),
    async (_req, res) => {
      const { body } = res.locals.validated as Validated<{ body: typeof emailBody }>;
      await resendVerification(db, body.email, appUrl);
      res.status(202).json({ success: true, data: null });
    },
  );

  router.post(
    "/password-reset",
    validate({ body: emailBody }),
    rateLimit(rateLimiter, [limits.emailPerIp, limits.emailPerIpAndEmail]),
    async (_req, res) => {
      const { body } = res.locals.validated as Validated<{ body: typeof emailBody }>;
      await requestPasswordReset(db, body.email, appUrl);
      res.status(202).json({ success: true, data: null });
    },
  );

  // From the reset email: a new password, every other session ended, signed in here.
  router.post("/password-reset/confirm", validate({ body: resetPasswordBody }), async (req, res) => {
    const { body } = res.locals.validated as Validated<{ body: typeof resetPasswordBody }>;
    const context = { userAgent: req.get("user-agent"), ipAddress: req.ip };
    signedIn(res, await resetPassword(db, body.token, body.password, context, auth));
  });

  router.post(
    "/login",
    validate({ body: loginBody }),
    rateLimit(rateLimiter, [limits.loginPerIp, limits.loginPerIpAndEmail]),
    async (req, res) => {
      const { body } = res.locals.validated as Validated<{ body: typeof loginBody }>;
      const result = await loginUser(
        db,
        body,
        { userAgent: req.get("user-agent"), ipAddress: req.ip },
        auth,
      );

      // The real owner got in: forgive their failed attempts. Only the per-(IP, email)
      // budget is cleared; the per-IP one keeps counting, or a credential-stuffing
      // script could reset its budget by logging into an account it owns.
      await resetRateLimit(rateLimiter, limits.loginPerIpAndEmail, req, res);

      // Refresh token: cookie only. Access token: body, held in memory by the client.
      setRefreshCookie(res, result.refreshToken, auth);
      res.status(200).json({
        success: true,
        data: { user: result.user, accessToken: result.accessToken, expiresIn: result.expiresIn },
      });
    },
  );

  // No body: the refresh token travels in the cookie. SameSite=Strict keeps other sites
  // from triggering this call with the user's cookie (see cookies.ts).
  router.post("/refresh", async (req, res) => {
    const token = readCookie(req, REFRESH_COOKIE_NAME);
    if (!token) {
      throw new AuthError("Refresh token missing", "REFRESH_TOKEN_MISSING");
    }

    try {
      const result = await refreshSession(db, token, auth);
      setRefreshCookie(res, result.refreshToken, auth);
      res.status(200).json({
        success: true,
        data: { user: result.user, accessToken: result.accessToken, expiresIn: result.expiresIn },
      });
    } catch (err) {
      // A 401/403 means this cookie is dead (or the session was just revoked): tell the
      // browser to drop it. Two exceptions:
      //  - A 5xx is OUR fault (say, the DB blipped) and must not log the user out.
      //  - REFRESH_TOKEN_ROTATED means another request carrying this same cookie just won
      //    the rotation, and ITS response is delivering the new cookie. Clearing here would
      //    race with that Set-Cookie: if this (losing) response is processed last, the
      //    browser ends up with no cookie and the user is logged out by a benign two-tab race.
      if (
        err instanceof AppError &&
        (err.statusCode === 401 || err.statusCode === 403) &&
        err.code !== "REFRESH_TOKEN_ROTATED"
      ) {
        clearRefreshCookie(res, auth);
      }
      throw err;
    }
  });

  // Always 204, with or without a valid cookie: logging out is idempotent, and the answer
  // must not reveal whether the token was real. The cookie is cleared either way.
  router.post("/logout", async (req, res) => {
    const sessionId = await logoutSession(db, readCookie(req, REFRESH_COOKIE_NAME));
    if (sessionId) req.log.info({ sessionId }, "Session logged out");
    clearRefreshCookie(res, auth);
    res.status(204).end();
  });

  // The caller, as the database sees them now. Stateless token check; the handler itself
  // reads the user, so a suspended account is refused here too.
  router.get("/me", requireAuth({ auth, db }), async (_req, res) => {
    const user = await getCurrentUser(db, getAuth(res).userId);
    res.status(200).json({ success: true, data: { user } });
  });

  // Revokes every session of the signed-in user. A destructive account-level action, so
  // it uses the strict check: a token from an already-ended session cannot call it.
  router.post("/logout-all", requireAuth({ auth, db }, { checkSession: true }), async (_req, res) => {
    const revokedSessions = await logoutEverywhere(db, getAuth(res).userId);
    clearRefreshCookie(res, auth);
    res.status(200).json({ success: true, data: { revokedSessions } });
  });

  return router;
}
