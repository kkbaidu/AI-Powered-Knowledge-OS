import { z } from "zod";

// In the body, not the URL: URLs are logged, and a question can be as confidential as a
// document ("is Dana being let go?").
export const searchBody = z.object({
  query: z.string().trim().min(1).max(500),
  workspaceId: z.uuid().optional(), // search one workspace instead of all visible ones
  limit: z.number().int().min(1).max(50).default(10),
});
