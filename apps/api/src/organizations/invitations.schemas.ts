import { z } from "zod";
import { email } from "../auth/auth.schemas.js";

export const createInvitationBody = z.object({ email, role: z.string().min(1).max(100) });

export type CreateInvitationInput = z.output<typeof createInvitationBody>;

export const acceptInvitationBody = z.object({ token: z.string().min(1).max(100) });
