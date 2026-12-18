import type { RateLimiter } from "../../infra/rateLimiter.js";
import type { CalendarDeps } from "../../dates/googleSync.js";
import { Router, type Response } from "express";
import { z } from "zod";
import { recordAudit } from "../../audit/audit.js";
import {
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
import { revokeIfUnused } from "../../connectors/googleGrants.js";
import { DRIVE_SCOPE, DriveError, type GoogleDrive } from "../../connectors/googleDrive.js";
import { GoogleAccessRevoked } from "../../connectors/googleOAuth.js";
import type { Database } from "../../db/client.js";
import { driveConnections } from "../../db/schema/index.js";
import { deleteDocument, type DocumentDeps } from "../../documents/documents.service.js";
import type { SecretBox } from "../../infra/secretBox.js";
import { AppError, BusinessRuleError, NotFoundError } from "../../types/errors.js";
import { eq } from "drizzle-orm";
import { googleConnect } from "../googleConnect.js";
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

interface Attempt {
  userId: string;
  organizationId: string;
  workspaceId: string;
}

const connectFlow = ({ db, appUrl, secureCookies }: DriveDeps) =>
  googleConnect<Attempt>({
    db,
    name: "Drive",
    callbackPath: "/api/v1/connectors/google-drive/callback",
    cookie: "oauth_drive",
    context: "drive.attempt",
    scope: DRIVE_SCOPE,
    notGranted: "drive_not_granted",
    appUrl,
    secureCookies,
  });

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
  const connect = connectFlow(deps);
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
      if (!refresh) throw new GoogleAccessRevoked("Token cannot be opened");
      return await drive.accessToken(refresh);
    } catch (err) {
      if (!(err instanceof GoogleAccessRevoked)) throw err;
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
    const url = connect.start(res, google(), {
      userId: getAuth(res).userId,
      organizationId: getMembership(res).organizationId,
      workspaceId: getWorkspace(res).id,
    });
    res.status(200).json({ success: true, data: { url } });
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
    // still serves another connection. Best effort: the connection is gone either way.
    if (deps.drive) {
      const { google: drive, secrets } = deps.drive;
      await revokeIfUnused(db, drive, connection.googleEmail, secrets.open(connection.refreshToken, REFRESH_TOKEN_CONTEXT));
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
  const connect = connectFlow(deps);
  const back = (res: Response, workspaceId: string | null, error?: string) => {
    const where = workspaceId ? `&workspace=${workspaceId}` : "";
    res.redirect(303, `${deps.appUrl}/#${error ? `drive-error=${error}` : "drive=connected"}${where}`);
  };

  router.get("/google-drive/callback", async (req, res) => {
    const returned = await connect.finish(req, res, deps.drive);
    const workspaceId = returned.attempt?.workspaceId ?? null;
    if (!deps.drive) return back(res, null, "unavailable");
    const { google: drive, secrets } = deps.drive;
    if (returned.error !== undefined) return back(res, workspaceId, returned.error);
    const { attempt, granted, discard } = returned;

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
    if (previous && previous.googleEmail !== granted.email) {
      await revokeIfUnused(db, drive, previous.googleEmail, secrets.open(previous.refreshToken, REFRESH_TOKEN_CONTEXT));
    }
    back(res, workspace.id);
  });

  return router;
}
