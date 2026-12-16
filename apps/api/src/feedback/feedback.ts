import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { DbExecutor } from "../db/client.js";
import { answerFeedback, feedbackReason, messages } from "../db/schema/index.js";

export type Feedback = { rating: "up" | "down"; reason: FeedbackReason | null; comment: string | null };
export type FeedbackReason = (typeof feedbackReason.enumValues)[number];

// A thumbs up says only that. A thumbs down may say why, and add a note.
export const feedbackBody = z.union([
  z.object({ rating: z.literal("up") }).strict(),
  z
    .object({
      rating: z.literal("down"),
      reason: z.enum(feedbackReason.enumValues).optional(),
      comment: z.string().trim().max(1_000).optional(),
    })
    .strict(),
]);

// Feedback is for finished answers in this conversation; the caller has already checked
// that the conversation is the person's own.
export async function findRatableAnswer(executor: DbExecutor, conversationId: string, messageId: string) {
  const [row] = await executor
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.id, messageId),
        eq(messages.conversationId, conversationId),
        eq(messages.role, "assistant"),
        eq(messages.status, "complete"),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function setFeedback(
  executor: DbExecutor,
  messageId: string,
  body: z.infer<typeof feedbackBody>,
): Promise<Feedback> {
  const values: Feedback =
    body.rating === "up"
      ? { rating: "up", reason: null, comment: null }
      : { rating: "down", reason: body.reason ?? null, comment: body.comment || null };
  await executor
    .insert(answerFeedback)
    .values({ messageId, ...values })
    .onConflictDoUpdate({ target: answerFeedback.messageId, set: { ...values, updatedAt: new Date() } });
  return values;
}

export async function clearFeedback(executor: DbExecutor, messageId: string): Promise<void> {
  await executor.delete(answerFeedback).where(eq(answerFeedback.messageId, messageId));
}

export async function feedbackFor(executor: DbExecutor, messageIds: string[]): Promise<Map<string, Feedback>> {
  if (messageIds.length === 0) return new Map();
  const rows = await executor
    .select({
      messageId: answerFeedback.messageId,
      rating: answerFeedback.rating,
      reason: answerFeedback.reason,
      comment: answerFeedback.comment,
    })
    .from(answerFeedback)
    .where(inArray(answerFeedback.messageId, messageIds));
  return new Map(rows.map(({ messageId, ...feedback }) => [messageId, feedback]));
}
