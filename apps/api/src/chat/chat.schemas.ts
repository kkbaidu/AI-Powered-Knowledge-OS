import { z } from "zod";

export const createConversationBody = z.object({
  workspaceId: z.uuid().optional(), // only this workspace; all visible ones when absent
});

export const sendMessageBody = z.object({
  content: z.string().trim().min(1).max(2_000),
});
