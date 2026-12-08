import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import type { Database } from "../../db/client.js";
import type { PermissionName } from "../../db/seed-data.js";
import { findMembership } from "../../organizations/organizations.repository.js";
import { InternalError, NotFoundError, PermissionError } from "../../types/errors.js";
import { getAuth } from "./requireAuth.js";

// What the caller may do in the organization named in the URL.
export interface MembershipContext {
  organizationId: string;
  role: string;
  permissions: ReadonlySet<string>;
}

// Handlers take the organization id from here, never from req.params: an id in this
// context has been proven to be one the caller belongs to. Throws a 500 (a bug, not a
// client error) if the route forgot requireMembership.
export function getMembership(res: Response): MembershipContext {
  const membership = res.locals.membership as MembershipContext | undefined;
  if (!membership) {
    throw new InternalError(new Error("getMembership called on a route without requireMembership"));
  }
  return membership;
}

export const organizationNotFound = () =>
  new NotFoundError("Organization not found", "ORGANIZATION_NOT_FOUND");

const organizationIdParam = z.uuid();

// Tenant boundary. Mount after requireAuth on every /organizations/:organizationId route.
// A malformed id, an unknown id and another tenant's id all get the same 404, so a caller
// cannot find out which organizations exist. Read from the database on every request, so
// a removed member or a changed role takes effect at once.
export function requireMembership(db: Database) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const id = organizationIdParam.safeParse(req.params.organizationId);
    const membership = id.success
      ? await findMembership(db, { organizationId: id.data, userId: getAuth(res).userId })
      : null;
    if (!membership) throw organizationNotFound();

    // 403, not 404: this person was a member, so the organization is no secret to them.
    if (membership.status !== "active") {
      throw new PermissionError("Your membership is suspended", "MEMBERSHIP_SUSPENDED");
    }

    res.locals.membership = {
      organizationId: membership.organizationId,
      role: membership.role,
      permissions: new Set(membership.permissions),
    } satisfies MembershipContext;
    next();
  };
}

// Mount after requireMembership. Checks a permission, never a role name, so roles stay
// editable data. The PermissionName type makes a misspelt permission a compile error.
export function requirePermission(permission: PermissionName) {
  return (_req: Request, res: Response, next: NextFunction): void => {
    if (!getMembership(res).permissions.has(permission)) {
      throw new PermissionError(`Missing permission: ${permission}`, "PERMISSION_DENIED");
    }
    next();
  };
}
