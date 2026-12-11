CREATE TYPE "public"."approval_status" AS ENUM('pending', 'approved', 'rejected', 'expired');--> statement-breakpoint
ALTER TYPE "public"."agent_run_status" ADD VALUE 'awaiting_approval' BEFORE 'completed';--> statement-breakpoint
ALTER TABLE "agent_run_steps" ADD COLUMN "approval" "approval_status";--> statement-breakpoint
ALTER TABLE "agent_run_steps" ADD COLUMN "decided_by" uuid;--> statement-breakpoint
ALTER TABLE "agent_run_steps" ADD COLUMN "decided_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "state" jsonb;--> statement-breakpoint
ALTER TABLE "agent_run_steps" ADD CONSTRAINT "agent_run_steps_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_run_steps_one_pending_uq" ON "agent_run_steps" USING btree ("run_id") WHERE "agent_run_steps"."approval" = 'pending';--> statement-breakpoint
ALTER TABLE "agent_run_steps" ADD CONSTRAINT "agent_run_steps_decided" CHECK (("agent_run_steps"."approval" is null or "agent_run_steps"."approval" = 'pending') = ("agent_run_steps"."decided_at" is null));