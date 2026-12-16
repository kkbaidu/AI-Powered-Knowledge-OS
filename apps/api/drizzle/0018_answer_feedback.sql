CREATE TYPE "public"."feedback_rating" AS ENUM('up', 'down');--> statement-breakpoint
CREATE TYPE "public"."feedback_reason" AS ENUM('wrong', 'unsupported', 'incomplete', 'outdated', 'missed', 'other');--> statement-breakpoint
CREATE TABLE "answer_feedback" (
	"message_id" uuid PRIMARY KEY NOT NULL,
	"rating" "feedback_rating" NOT NULL,
	"reason" "feedback_reason",
	"comment" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "answer_feedback_reason_only_down" CHECK ("answer_feedback"."rating" = 'down' or ("answer_feedback"."reason" is null and "answer_feedback"."comment" is null))
);
--> statement-breakpoint
ALTER TABLE "answer_feedback" ADD CONSTRAINT "answer_feedback_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "answer_feedback_rating_updated_idx" ON "answer_feedback" USING btree ("rating","updated_at");