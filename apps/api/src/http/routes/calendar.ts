import { Router, type CookieOptions, type Request, type Response } from "express";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { newAuthorizationRequest, type AuthorizationRequest } from "../../auth/google.js";
import { readCookie } from "../../auth/cookies.js";
import type { Config } from "../../config.js";
import { CALENDAR_SCOPE, type GoogleCalendar } from "../../connectors/googleCalendar.js";
import { revokeIfUnused } from "../../connectors/googleGrants.js";
import { REFRESH_TOKEN_CONTEXT, type CalendarDeps } from "../../dates/googleSync.js";
import type { Database } from "../../db/client.js";
import { calendarConnections } from "../../db/schema/index.js";
import { AppError } from "../../types/errors.js";
import { getAuth, requireAuth } from "../middleware/requireAuth.js";
import { validate, type Validated } from "../middleware/validate.js";

// A person's Google Calendar connection (ADR-058). Theirs alone: it isn't part of any
// organization, and it can only touch the calendars Atlas makes in it.
export interface CalendarRouterDeps {
  db: Database;
  auth: Config["auth"];
  appUrl: string;
  calendar?: CalendarDeps;
}

const CALLBACK_PATH = "/api/v1/connectors/google-calendar/callback";
const ATTEMPT_COOKIE = "oauth_calendar";
const ATTEMPT_CONTEXT = "calendar.attempt";
// As Drive's: Lax so it comes back on Google's redirect, 10 minutes, only on the callback,
// and sealed, so the browser can neither read nor change it.
const attemptCookie = (secure: boolean): CookieOptions => ({ httpOnly: true, secure, sameSite: "lax", path: CALLBACK_PATH });

// Where to send the person back to: the dates they were about to add, if any.
const returnTo = z.object({ organizationId: z.uuid(), workspaceId: z.uuid(), documentId: z.uuid() });
const connectBody = z.object({ returnTo: returnTo.optional() });

interface Attempt extends AuthorizationRequest {
  userId: string;
  returnTo?: z.infer<typeof returnTo>;
}

const unavailable = () => new AppError({ code: "CONNECTOR_UNAVAILABLE", message: "Google Calendar is not set up on this server", statusCode: 503 });

export function calendarRouter(deps: CalendarRouterDeps): Router {
  const { db } = deps;
  const router = Router();
  const signedIn = requireAuth({ auth: deps.auth, db });
  const google = () => {
    if (!deps.calendar) throw unavailable();
    return deps.calendar;
  };

  router.get("/google-calendar", signedIn, async (_req, res) => {
    const [connection] = await db.select().from(calendarConnections).where(eq(calendarConnections.userId, getAuth(res).userId));
    res.status(200).json({
      success: true,
      data: {
        available: Boolean(deps.calendar),
        connection: connection ? { googleEmail: connection.googleEmail, status: connection.status, connectedAt: connection.createdAt } : null,
      },
    });
  });

  // Starts connecting: the page navigates to the returned URL, and Google sends the person
  // back to the callback below.
  router.post("/google-calendar/connect", signedIn, validate({ body: connectBody }), async (_req, res) => {
    const { body } = res.locals.validated as Validated<{ body: typeof connectBody }>;
    const { google: calendar, secrets } = google();
    const attempt: Attempt = { ...newAuthorizationRequest(), userId: getAuth(res).userId, ...(body.returnTo ? { returnTo: body.returnTo } : {}) };
    res.cookie(ATTEMPT_COOKIE, secrets.seal(JSON.stringify(attempt), ATTEMPT_CONTEXT), { ...attemptCookie(deps.auth.secureCookies), maxAge: 10 * 60 * 1000 });
    res.status(200).json({ success: true, data: { url: calendar.authorizationUrl(attempt, `${deps.appUrl}${CALLBACK_PATH}`) } });
  });

  // The calendars Atlas made stay in Google: they're the person's now, to keep or delete.
  router.delete("/google-calendar", signedIn, async (_req, res) => {
    const [removed] = await db.delete(calendarConnections).where(eq(calendarConnections.userId, getAuth(res).userId)).returning();
    if (removed && deps.calendar) {
      const { google: calendar, secrets } = deps.calendar;
      await revokeIfUnused(db, calendar, removed.googleEmail, secrets.open(removed.refreshToken, REFRESH_TOKEN_CONTEXT));
    }
    res.status(204).end();
  });

  // Google sends the person back here. A navigation, not a fetch: it answers with a
  // redirect to the web app, with what happened after "#" for the page to show.
  router.get("/google-calendar/callback", async (req: Request, res: Response) => {
    const sealed = readCookie(req, ATTEMPT_COOKIE);
    res.clearCookie(ATTEMPT_COOKIE, attemptCookie(deps.auth.secureCookies)); // one use, whatever happens next
    const opened = sealed && deps.calendar ? deps.calendar.secrets.open(sealed, ATTEMPT_CONTEXT) : null;
    const attempt = opened ? (JSON.parse(opened) as Attempt) : null;
    const back = (error?: string) => {
      const target = attempt?.returnTo;
      const where = target ? `&org=${target.organizationId}&workspace=${target.workspaceId}&document=${target.documentId}` : "";
      res.redirect(303, `${deps.appUrl}/#${error ? `calendar-error=${error}` : "calendar=connected"}${where}`);
    };
    if (!deps.calendar) return back("unavailable");
    const { google: calendar, secrets } = deps.calendar;
    if (req.query.error === "access_denied") return back("cancelled");

    // The state must match this browser's attempt. Otherwise someone could finish their own
    // connection in your browser, and your events would go to their calendar.
    const { code, state } = req.query;
    if (!attempt || typeof code !== "string" || typeof state !== "string" || state !== attempt.state) {
      req.log.warn({ hasAttempt: Boolean(attempt) }, "Calendar connect: state missing or mismatched");
      return back("failed");
    }

    let granted: Awaited<ReturnType<GoogleCalendar["exchange"]>>;
    try {
      granted = await calendar.exchange(code, attempt, `${deps.appUrl}${CALLBACK_PATH}`);
    } catch (err) {
      req.log.error({ err }, "Calendar connect: code exchange failed");
      return back("failed");
    }
    const discard = () => revokeIfUnused(db, calendar, granted.email, granted.refreshToken);
    if (!granted.scopes.includes(CALENDAR_SCOPE)) {
      await discard();
      return back("calendar_not_granted");
    }

    const [previous] = await db.select().from(calendarConnections).where(eq(calendarConnections.userId, attempt.userId));
    try {
      const values = { googleEmail: granted.email, refreshToken: secrets.seal(granted.refreshToken, REFRESH_TOKEN_CONTEXT), status: "active" as const };
      await db
        .insert(calendarConnections)
        .values({ userId: attempt.userId, ...values })
        .onConflictDoUpdate({ target: calendarConnections.userId, set: { ...values, updatedAt: new Date() } });
    } catch (err) {
      // The account was deleted in the ten minutes since: nothing to connect it to.
      req.log.warn({ err }, "Calendar connect: could not save the connection");
      await discard();
      return back("failed");
    }
    // Another account's token is no longer needed. The same account's old token needs
    // nothing: revoking it would end the new grant too.
    if (previous && previous.googleEmail !== granted.email) {
      await revokeIfUnused(db, calendar, previous.googleEmail, secrets.open(previous.refreshToken, REFRESH_TOKEN_CONTEXT));
    }
    req.log.info({ userId: attempt.userId }, "Google Calendar connected");
    back();
  });

  return router;
}
