import { sql } from "drizzle-orm";
import { check, index, pgEnum, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { messages } from "./chat.js";
import { timestamps } from "./identity.js";

export const feedbackRating = pgEnum("feedback_rating", ["up", "down"]);
// Why an answer was flagged. "missed": the answer said "not found", but it is in the
// documents. The rest are for answers that said something.
export const feedbackReason = pgEnum("feedback_reason", ["wrong", "unsupported", "incomplete", "outdated", "missed", "other"]);

/* ───────────── answer feedback ───────────── */
// One rating per answer. A conversation has one reader, so its answers have one rater:
// rating again replaces the rating. Deleting the conversation deletes the feedback, so a
// flag never outlives what it is about (ADR-042).
export const answerFeedback = pgTable(
  "answer_feedback",
  {
    messageId: uuid("message_id")
      .primaryKey()
      .references(() => messages.id, { onDelete: "cascade" }),
    rating: feedbackRating("rating").notNull(),
    // Only with "down"; optional even then, since one click should be enough to flag.
    reason: feedbackReason("reason"),
    comment: text("comment"),
    ...timestamps,
  },
  (t) => [
    index("answer_feedback_rating_updated_idx").on(t.rating, t.updatedAt),
    check("answer_feedback_reason_only_down", sql`${t.rating} = 'down' or (${t.reason} is null and ${t.comment} is null)`),
  ],
);
