import { z } from "zod";
import { AUDIT_ACTIONS } from "./audit.js";

// Prefixes the filter accepts ("member.", "agent."), from the actions that exist.
const PREFIXES = [...new Set(AUDIT_ACTIONS.map((a) => `${a.split(".")[0]}.`))];

export const auditQuery = z.object({
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  // One action, or a group of them: only names that exist, so the filter is never free text.
  action: z.enum([...AUDIT_ACTIONS, ...PREFIXES] as [string, ...string[]]).optional(),
  actorId: z.uuid().optional(),
});
