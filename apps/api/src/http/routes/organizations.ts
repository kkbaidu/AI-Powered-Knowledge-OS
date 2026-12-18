import { auditRouter } from "./audit.js";
import { recordAudit } from "../../audit/audit.js";
import { Router } from "express";
import type { Config } from "../../config.js";
import type { Database } from "../../db/client.js";
import type { AgentModel } from "../../ai/agentModel.js";
import type { ChatModel } from "../../ai/chat.js";
import type { EmbeddingProvider } from "../../ai/embeddings.js";
import type { DocumentQueue } from "../../infra/documentQueue.js";
import type { RateLimiter } from "../../infra/rateLimiter.js";
import type { FileStorage } from "../../infra/storage.js";
import type { DriveDeps } from "./drive.js";
import {
  findOrganizationById,
  listOrganizationsForUser,
  updateOrganizationName,
} from "../../organizations/organizations.repository.js";
import {
  createOrganizationBody,
  deleteOrganizationBody,
  transferOwnershipBody,
  updateOrganizationBody,
} from "../../organizations/organizations.schemas.js";
import { transferOwnership } from "../../organizations/transferOwnership.js";
import { deleteOrganization } from "../../organizations/deleteOrganization.js";
import { accountInUse } from "../../connectors/driveConnections.js";
import { REFRESH_TOKEN_CONTEXT } from "../../connectors/driveSync.js";
import { logger } from "../../logger.js";
import { createOrganization, toPublicOrganization } from "../../organizations/organizations.service.js";
import { getAuth, requireAuth } from "../middleware/requireAuth.js";
import {
  getMembership,
  organizationNotFound,
  requireMembership,
  requirePermission,
} from "../middleware/requireMembership.js";
import { validate, type Validated } from "../middleware/validate.js";
import { listRoles } from "../../organizations/members.repository.js";
import { agentsRouter } from "./agents.js";
import { chatRouter } from "./chat.js";
import { invitationsRouter } from "./invitations.js";
import { membersRouter } from "./members.js";
import { searchRouter } from "./search.js";
import { qualityRouter } from "./quality.js";
import { sourcesRouter } from "./sources.js";
import { workspacesRouter } from "./workspaces.js";

export interface OrganizationsRouterDeps {
  db: Database;
  auth: Config["auth"];
  storage: FileStorage;
  documentQueue: DocumentQueue;
  rateLimiter: RateLimiter;
  appUrl: string;
  embedder?: EmbeddingProvider;
  chatModel?: ChatModel;
  agentModel?: AgentModel;
  // The Google Drive connector, when configured (ADR-043).
  drive?: DriveDeps["drive"];
  calendar?: DriveDeps["calendar"];
}

export function organizationsRouter(deps: OrganizationsRouterDeps): Router {
  const { db, auth, storage, documentQueue, rateLimiter, appUrl, embedder, chatModel, agentModel } = deps;
  const router = Router();

  // Every route here touches tenant data, so all of them use the session-checked mode: a
  // logged-out or suspended user is refused at once, for one extra indexed read. It runs
  // before validation, so an anonymous caller learns nothing about the expected body.
  router.use(requireAuth({ auth, db }, { checkSession: true }));

  router.post("/", validate({ body: createOrganizationBody }), async (_req, res) => {
    const { body } = res.locals.validated as Validated<{ body: typeof createOrganizationBody }>;
    const data = await createOrganization(db, getAuth(res).userId, body);
    res.status(201).json({ success: true, data });
  });

  router.get("/", async (_req, res) => {
    const organizations = await listOrganizationsForUser(db, getAuth(res).userId);
    res.status(200).json({ success: true, data: { organizations } });
  });

  // Any active member may read. The permissions let a client hide what the user cannot do;
  // the server still checks every request.
  router.get("/:organizationId", requireMembership(db), async (_req, res) => {
    const { organizationId, role, permissions } = getMembership(res);
    const organization = await findOrganizationById(db, organizationId);
    if (!organization) throw organizationNotFound(); // deleted since the membership check
    res.status(200).json({
      success: true,
      data: { organization: toPublicOrganization(organization), role, permissions: [...permissions] },
    });
  });

  router.patch(
    "/:organizationId",
    requireMembership(db),
    requirePermission("organization.update"),
    validate({ body: updateOrganizationBody }),
    async (_req, res) => {
      const { body } = res.locals.validated as Validated<{ body: typeof updateOrganizationBody }>;
      const { organizationId } = getMembership(res);
      const organization = await db.transaction(async (tx) => {
        const before = await findOrganizationById(tx, organizationId);
        const updated = await updateOrganizationName(tx, organizationId, body.name);
        if (!before || !updated) return null;
        if (before.name !== updated.name) {
          await recordAudit(tx, {
            organizationId,
            actorId: getAuth(res).userId,
            action: "organization.updated",
            target: { type: "organization", id: organizationId },
            metadata: { name: { from: before.name, to: updated.name } },
          });
        }
        return updated;
      });
      if (!organization) throw organizationNotFound(); // deleted since the membership check
      res.status(200).json({ success: true, data: { organization: toPublicOrganization(organization) } });
    },
  );

  // Owner only (organization.delete is in no other role), with the name typed out. The
  // database part is one transaction; files leave storage through the worker (ADR-049).
  router.delete(
    "/:organizationId",
    requireMembership(db),
    requirePermission("organization.delete"),
    validate({ body: deleteOrganizationBody }),
    async (req, res) => {
      const { body } = res.locals.validated as Validated<{ body: typeof deleteOrganizationBody }>;
      const { organizationId } = getMembership(res);
      const deleted = await deleteOrganization(db, organizationId, getAuth(res).userId, body.name);
      req.log.info({ organizationId, documents: deleted.documents }, "Organization deleted");
      res.status(204).end();
      // Drive access ends at Google too, unless the account still serves another
      // organization (Google revokes the whole grant, not one token). Best effort, as when
      // a folder is disconnected: the tokens are deleted here either way.
      if (!deps.drive) return;
      const { google, secrets } = deps.drive;
      const emails = new Set<string>();
      for (const grant of deleted.driveGrants) {
        if (emails.has(grant.googleEmail)) continue;
        emails.add(grant.googleEmail);
        const refresh = secrets.open(grant.refreshToken, REFRESH_TOKEN_CONTEXT);
        if (!refresh || (await accountInUse(db, grant.googleEmail, null))) continue;
        await google.revoke(refresh).catch((err: unknown) => logger.warn({ err }, "Could not revoke a Drive token"));
      }
    },
  );

  // Hands the organization to another member (ADR-052). Who may is checked in the service,
  // under the organization's lock: only the person in owner_id.
  router.put("/:organizationId/owner", requireMembership(db), validate({ body: transferOwnershipBody }), async (req, res) => {
    const { body } = res.locals.validated as Validated<{ body: typeof transferOwnershipBody }>;
    const { organizationId } = getMembership(res);
    const transfer = { organizationId, actorId: getAuth(res).userId, newOwnerId: body.userId };
    const { previousOwnerRole } = await transferOwnership(db, transfer);
    req.log.info(transfer, "Organization ownership transferred");
    res.status(200).json({ success: true, data: { ownerId: body.userId, role: previousOwnerRole } });
  });

  // Any member may read the roles. "assignable" says whether the caller could give the role
  // (invite with it, or change someone to it): the same rule the server enforces, that a
  // role may not hold a permission the caller lacks.
  router.get("/:organizationId/roles", requireMembership(db), async (_req, res) => {
    const { organizationId, permissions } = getMembership(res);
    const roles = (await listRoles(db, organizationId)).map((role) => ({
      ...role,
      assignable: role.permissions.every((p) => permissions.has(p)),
    }));
    res.status(200).json({ success: true, data: { roles } });
  });

  router.use("/:organizationId/members", requireMembership(db), membersRouter(db));
  router.use("/:organizationId/invitations", requireMembership(db), invitationsRouter(db, appUrl));
  router.use("/:organizationId/audit", requireMembership(db), auditRouter(db));
  router.use("/:organizationId/workspaces", requireMembership(db), workspacesRouter({
      db,
      storage,
      documentQueue,
      appUrl,
      secureCookies: auth.secureCookies,
      rateLimiter,
      ...(deps.drive ? { drive: deps.drive } : {}),
      ...(deps.calendar ? { calendar: deps.calendar } : {}),
    }));
  router.use("/:organizationId/sources", requireMembership(db), sourcesRouter(db));
  router.use("/:organizationId/quality", requireMembership(db), qualityRouter(db));
  router.use(
    "/:organizationId/search",
    requireMembership(db),
    searchRouter({ db, rateLimiter, ...(embedder ? { embedder } : {}) }),
  );
  router.use(
    "/:organizationId/conversations",
    requireMembership(db),
    chatRouter({ db, rateLimiter, ...(embedder ? { embedder } : {}), ...(chatModel ? { chatModel } : {}) }),
  );

  router.use(
    "/:organizationId/agents",
    requireMembership(db),
    agentsRouter({ db, rateLimiter, storage, documentQueue, ...(embedder ? { embedder } : {}), ...(agentModel ? { agentModel } : {}) }),
  );

  return router;
}
