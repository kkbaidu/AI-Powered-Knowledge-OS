import { z } from "zod";

const name = z.string().trim().min(1).max(100);
const visibility = z.enum(["organization", "private"]);

export const createWorkspaceBody = z.object({
  name,
  visibility: visibility.default("organization"),
});

export type CreateWorkspaceInput = z.output<typeof createWorkspaceBody>;

export const updateWorkspaceBody = z
  .object({ name: name.optional(), visibility: visibility.optional(), archived: z.boolean().optional() })
  .refine((body) => Object.values(body).some((v) => v !== undefined), "must change at least one field");

export type UpdateWorkspaceInput = z.output<typeof updateWorkspaceBody>;
