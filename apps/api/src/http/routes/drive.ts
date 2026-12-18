import type { RateLimiter } from "../../infra/rateLimiter.js";
import type { CalendarDeps } from "../../dates/googleSync.js";
import { Router, type CookieOptions, type Request, type Response } from "express";
import { z } from "zod";
import { recordAudit } from "../../audit/audit.js";
import { newAuthorizationRequest, type AuthorizationRequest } from "../../auth/google.js";
import { readCookie } from "../../auth/cookies.js";
import {
  accountInUse,
  chooseFolder,
  connectionDocumentIds,
  connectorStillAllowed,
  fileSummary,
  findConnection,
  requestSync,
  saveConnection,
  type DriveConnection,
} from "../../connectors/driveConnections.js";
import { REFRESH_TOKEN_CONTEXT } from "../../connectors/driveSync.js";
import { DRIVE_SCOPE, DriveAccessRevoked, DriveError, type GoogleDrive } from "../../connectors/googleDrive.js";
import type { Database } from "../../db/client.js";
import { driveConnections } from "../../db/schema/index.js";
import { deleteDocument, type DocumentDeps } from "../../documents/documents.service.js";
import type { SecretBox } from "../../infra/secretBox.js";
import { logger } from "../../logger.js";
import { AppError, BusinessRuleError, NotFoundError } from "../../types/errors.js";
import { eq } from "drizzle-orm";
import { getAuth } from "../middleware/requireAuth.js";
import { getMembership, requirePermission } from "../middleware/requireMembership.js";
import { getWorkspace } from "../middleware/requireWorkspace.js";
import { validate, type Validated } from "../middleware/validate.js";

// What the folder picker says when Drive fails. Only a missing folder is the person's to fix
// by choosing another; the rest are about Google or this server's setup.
function folderError(err: unknown): unknown {
  if (!(err instanceof DriveError)) return err;
  if (err.code === "folder_not_found") return new NotFoundError("That folder can't be opened", "DRIVE_FOLDER_NOT_FOUND");
  if (err.code === "drive_api_disabled") {
    return new AppError({
      code: "DRIVE_API_DISABLED",
      message: "The Google Drive API is turned off for this server. Whoever runs Atlas needs to enable it in Google Cloud.",
      statusCode: 503,
    });
  }
  return new AppError({ code: "DRIVE_UNAVAILABLE", message: "Google Drive didn't answer. Try again shortly.", statusCode: 502 });
}

// The Google Drive connector (ADR-043). `drive` is absent when it isn't configured.
export interface DriveDeps extends DocumentDeps {
  rateLimiter?: RateLimiter; // for reading dates (ADR-057)
  calendar?: CalendarDeps; // for adding them to Google Calendar (ADR-058)
  drive?: { google: GoogleDrive; secrets: SecretBox };
  appUrl: string;
  secureCookies: boolean;
}

const CALLBACK_PATH = "/api/v1/connectors/google-drive/callback";
const ATTEMPT_COOKIE = "oauth_drive";
const ATTEMPT_CONTEXT = "drive.attempt";
// Like the sign-in cookie: Lax, so it comes back on Google's redirect; 10 minutes; only
// on the callback. Sealed, so the browser can neither read nor change what it carries.
const attemptCookie = (secure: boolean): CookieOptions => ({ httpOnly: true, secure, sameSite: "lax", path: CALLBACK_PATH });

interface Attempt extends AuthorizationRequest {
  userId: string;
  organizationId: string;
  workspaceId: string;
}

const unavailable = () => new AppError({ code: "CONNECTOR_UNAVAILABLE", message: "Google Drive is not set up on this server", statusCode: 503 });
const notConnected = () => new NotFoundError("This workspace has no Google Drive folder", "DRIVE_NOT_CONNECTED");

function refuseIfArchived(res: Response) {
  if (getWorkspace(res).archivedAt) throw new BusinessRuleError("This workspace is archived", "WORKSPACE_ARCHIVED");
}

export async function toPublicConnection(db: Database, c: DriveConnection) {
  return {
    status: c.status,
    googleEmail: c.googleEmail,
    folder: c.folderId ? { id: c.folderId, name: c.folderName } : null,
    lastSyncedAt: c.lastSyncedAt,
    syncing: c.syncStartedAt !== null || (c.status === "active" && c.syncRequestedAt !== null),
    lastError: c.lastError,
    files: await fileSummary(db, c.id),
  };
}

// Mounted at /organizations/:id/workspaces/:id/drive, behind requireWorkspace. Connecting
// a folder publishes its files to everyone in the workspace, so it is for people who may
// manage integrations, and only on workspaces they can see.
export function driveRouter(deps: DriveDeps): Router {
  const { db } = deps;
  const router = Router();
  router.use(requirePermission("integration.manage"));

  const connected = async (res: Response) => {
    const connection = await findConnection(db, getWorkspace(res).id);
    if (!connection) throw notConnected();
    return connection;
  };
  const google = () => {
    if (!deps.drive) throw unavailable();
    return deps.drive;
  };
  // An access token for browsing folders; a refused token marks the connection for reconnecting.
  const accessToken = async (connection: DriveConnection) => {
    const { google: drive, secrets } = google();
    const refresh = secrets.open(connection.refreshToken, REFRESH_TOKEN_CONTEXT);
    try {
      if (!refresh) throw new DriveAccessRevoked("Token cannot be opened");
      return await drive.accessToken(refresh);
    } catch (err) {
      if (!(err instanceof DriveAccessRevoked)) throw err;
      await db.update(driveConnections).set({ status: "needs_reconnect", lastError: "access_revoked" }).where(eq(driveConnections.id, connection.id));
      throw new BusinessRuleError("Google no longer lets Atlas read this Drive. Connect again.", "DRIVE_ACCESS_REVOKED");
    }
  };

  router.get("/", async (_req, res) => {
    const connection = await findConnection(db, getWorkspace(res).id);
    res.status(200).json({
      success: true,
      data: { available: Boolean(deps.drive), connection: connection ? await toPublicConnection(db, connection) : null },
    });
  });

  // Starts connecting: the page navigates to the returned URL, and Google sends the
  // person back to the callback below.
  router.post("/connect", async (_req, res) => {
    refuseIfArchived(res);
    const { google: drive, secrets } = google();
    const attempt: Attempt = {
      ...newAuthorizationRequest(),
      userId: getAuth(res).userId,
      organizationId: getMembership(res).organizationId,
      workspaceId: getWorkspace(res).id,
    };
    res.cookie(ATTEMPT_COOKIE, secrets.seal(JSON.stringify(attempt), ATTEMPT_CONTEXT), {
      ...attemptCookie(deps.secureCookies),
      maxAge: 10 * 60 * 1000,
    });
    res.status(200).json({ success: true, data: { url: drive.authorizationUrl(attempt, `${deps.appUrl}${CALLBACK_PATH}`) } });
  });

  // The folder picker: a folder's subfolders, or at the top, My Drive and shared drives.
  router.get("/folders", validate({ query: z.object({ parent: z.string().regex(/^[\w-]{1,200}$/).optional() }) }), async (_req, res) => {
    const { query } = res.locals.validated as Validated<{ query: z.ZodObject<{ parent: z.ZodOptional<z.ZodString> }> }>;
    const connection = await connected(res);
    const token = await accessToken(connection);
    const { google: drive } = google();
    const parent = query.parent ?? "root";
    try {
      const folders: { id: string; name: string }[] = [];
      for await (const item of drive.children(token, parent)) {
        if (item.mimeType === "application/vnd.google-apps.folder") folders.push({ id: item.id, name: item.name });
        if (folders.length >= 500) break;
      }
      folders.sort((a, b) => a.name.localeCompare(b.name));
      const current = parent === "root" ? { id: "root", name: "My Drive" } : await drive.folder(token, parent);
      const sharedDrives = parent === "root" ? await drive.sharedDrives(token) : [];
      res.status(200).json({ success: true, data: { folder: current, folders, sharedDrives } });
    } catch (err) {
      throw folderError(err);
    }
  });

  router.put("/folder", validate({ body: z.object({ folderId: z.string().regex(/^[\w-]{1,200}$/).refine((id) => id !== "root", "Choose a folder, not all of My Drive") }) }), async (_req, res) => {
    const { body } = res.locals.validated as Validated<{ body: z.ZodObject<{ folderId: z.ZodString }> }>;
    refuseIfArchived(res);
    const connection = await connected(res);
    const token = await accessToken(connection);
    const folder = await google()
      .google.folder(token, body.folderId)
      .catch((err: unknown) => {
        throw folderError(err);
      });
    const workspace = getWorkspace(res);
    const updated = await db.transaction(async (tx) => {
      const row = await chooseFolder(tx, connection.id, folder);
      await recordAudit(tx, {
        organizationId: workspace.organizationId,
        actorId: getAuth(res).userId,
        action: "drive.folder_chosen",
        target: { type: "workspace", id: workspace.id },
        metadata: { workspace: workspace.name, folder: row.folderName, googleEmail: row.googleEmail },
      });
      return row;
    });
    res.status(200).json({ success: true, data: { connection: await toPublicConnection(db, updated) } });
  });

  router.post("/sync", async (_req, res) => {
    refuseIfArchived(res);
    const connection = await connected(res);
    if (connection.status !== "active") {
      throw new BusinessRuleError("Choose a folder, or connect again, before syncing", "DRIVE_NOT_ACTIVE");
    }
    await requestSync(db, connection.id);
    const fresh = (await findConnection(db, connection.workspaceId))!;
    res.status(202).json({ success: true, data: { connection: await toPublicConnection(db, fresh) } });
  });

  // Disconnecting removes what the folder brought in: those documents are copies of Drive
  // files, kept in step with it, and would silently go stale.
  router.delete("/", async (_req, res) => {
    refuseIfArchived(res);
    const connection = await connected(res);
    const workspace = getWorkspace(res);
    const documentIds = await connectionDocumentIds(db, connection.id);
    for (const id of documentIds) {
      await deleteDocument(deps, workspace.id, id, getAuth(res).userId).catch((err: unknown) => {
        if (!(err instanceof NotFoundError)) throw err;
      });
    }
    await db.transaction(async (tx) => {
      await tx.delete(driveConnections).where(eq(driveConnections.id, connection.id));
      await recordAudit(tx, {
        organizationId: workspace.organizationId,
        actorId: getAuth(res).userId,
        action: "drive.disconnected",
        target: { type: "workspace", id: workspace.id },
        metadata: { workspace: workspace.name, folder: connection.folderName, googleEmail: connection.googleEmail, documentsRemoved: documentIds.length },
      });
    });
    // Tell Google too, so the token is dead and not only forgotten, unless the account
    // still serves another workspace. Best effort: the connection is gone either way.
    const refresh = deps.drive?.secrets.open(connection.refreshToken, REFRESH_TOKEN_CONTEXT);
    if (refresh && !(await accountInUse(db, connection.googleEmail, null))) {
      deps.drive!.google.revoke(refresh).catch((err: unknown) => logger.warn({ err }, "Could not revoke a Drive token"));
    }
    res.status(204).end();
  });

  return router;
}

// Google sends the person back here. A navigation, not a fetch: it answers with a redirect
// to the web app, with what happened after "#" for the page to show.
export function driveCallbackRouter(deps: DriveDeps): Router {
  const { db } = deps;
  const router = Router();
  const back = (res: Response, workspaceId: string | null, error?: string) => {
    const where = workspaceId ? `&workspace=${workspaceId}` : "";
    res.redirect(303, `${deps.appUrl}/#${error ? `drive-error=${error}` : "drive=connected"}${where}`);
  };

  router.get("/google-drive/callback", async (req: Request, res: Response) => {
    const sealed = readCookie(req, ATTEMPT_COOKIE);
    res.clearCookie(ATTEMPT_COOKIE, attemptCookie(deps.secureCookies)); // one use, whatever happens next
    if (!deps.drive) return back(res, null, "unavailable");
    const { google: drive, secrets } = deps.drive;
    const opened = sealed ? secrets.open(sealed, ATTEMPT_CONTEXT) : null;
    const attempt = opened ? (JSON.parse(opened) as Attempt) : null;
    const workspaceId = attempt?.workspaceId ?? null;
    if (req.query.error === "access_denied") return back(res, workspaceId, "cancelled");

    // The state must match this browser's attempt. Otherwise someone could finish their
    // own connection in your browser, and your Drive would fill their workspace.
    const { code, state } = req.query;
    if (!attempt || typeof code !== "string" || typeof state !== "string" || state !== attempt.state) {
      req.log.warn({ hasAttempt: Boolean(attempt) }, "Drive connect: state missing or mismatched");
      return back(res, workspaceId, "failed");
    }

    let granted: Awaited<ReturnType<GoogleDrive["exchange"]>>;
    try {
      granted = await drive.exchange(code, attempt, `${deps.appUrl}${CALLBACK_PATH}`);
    } catch (err) {
      req.log.error({ err }, "Drive connect: code exchange failed");
      return back(res, workspaceId, "failed");
    }
    // Revoked only if no connection uses the account: see accountInUse.
    const discard = async () => {
      if (!(await accountInUse(db, granted.email, null))) void drive.revoke(granted.refreshToken).catch(() => undefined);
    };
    if (!granted.scopes.includes(DRIVE_SCOPE)) {
      await discard();
      return back(res, workspaceId, "drive_not_granted");
    }

    // Ten minutes have passed at most, but rights can change: check them again now.
    const pending = {
      organizationId: attempt.organizationId,
      workspaceId: attempt.workspaceId,
      connectedBy: attempt.userId,
    } as DriveConnection;
    const workspace = await connectorStillAllowed(db, pending);
    if (!workspace || workspace.archivedAt) {
      await discard();
      return back(res, workspaceId, "not_allowed");
    }

    const previous = await findConnection(db, workspace.id);
    await db.transaction(async (tx) => {
      const connection = await saveConnection(tx, {
        organizationId: workspace.organizationId,
        workspaceId: workspace.id,
        connectedBy: attempt.userId,
        googleEmail: granted.email,
        refreshToken: secrets.seal(granted.refreshToken, REFRESH_TOKEN_CONTEXT),
      });
      await recordAudit(tx, {
        organizationId: workspace.organizationId,
        actorId: attempt.userId,
        action: "drive.connected",
        target: { type: "workspace", id: workspace.id },
        metadata: { workspace: workspace.name, googleEmail: connection.googleEmail, reconnected: Boolean(previous) },
      });
    });
    // A token from another account that nothing else uses is no longer needed. The same
    // account's old token needs nothing: revoking it would end the new one too.
    const old = previous ? secrets.open(previous.refreshToken, REFRESH_TOKEN_CONTEXT) : null;
    if (old && previous!.googleEmail !== granted.email && !(await accountInUse(db, previous!.googleEmail, null))) {
      void drive.revoke(old).catch(() => undefined);
    }
    back(res, workspace.id);
  });

  return router;
}
