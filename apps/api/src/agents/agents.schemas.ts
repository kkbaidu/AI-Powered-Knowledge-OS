import { z } from "zod";
import { TOOL_NAMES } from "./tools.js";

const tools = z
  .array(z.enum(TOOL_NAMES))
  .min(1)
  .refine((list) => new Set(list).size === list.length, "Each tool may be listed once");

export const createAgentBody = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300).optional(),
  instructions: z.string().trim().min(1).max(4_000),
  workspaceId: z.uuid().optional(), // only this workspace; all the runner can see when absent
  tools,
});

export const updateAgentBody = z
  .object({
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(300).nullable(),
    instructions: z.string().trim().min(1).max(4_000),
    workspaceId: z.uuid().nullable(),
    tools,
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, "Nothing to update");

export const runAgentBody = z.object({
  input: z.string().trim().min(1).max(2_000),
});

// approve: true runs the action; false declines it, and the model is told (with the reason).
export const decisionBody = z.object({
  approve: z.boolean(),
  reason: z.string().trim().min(1).max(500).optional(),
});
