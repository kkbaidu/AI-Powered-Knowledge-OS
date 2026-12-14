import type { NextFunction, Request, Response } from "express";
import { withRequestOrigin } from "../../audit/context.js";
import { clientIp } from "./rateLimit.js";

// Makes the request's client address and id available to audit events written anywhere
// below (ADR-025). After requestId, and after "trust proxy" is set, so req.ip is the client.
export function auditContext(req: Request, _res: Response, next: NextFunction): void {
  withRequestOrigin({ ip: clientIp(req), requestId: String(req.id) }, next);
}
