CREATE TYPE "public"."document_origin" AS ENUM('upload', 'agent');--> statement-breakpoint
CREATE TYPE "public"."agent_trigger_event" AS ENUM('document_ready');--> statement-breakpoint
ALTER TYPE "public"."agent_run_status" ADD VALUE 'queued' BEFORE 'running';--> statement-breakpoint
CREATE TABLE "agent_triggers" (
	"agent_id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"event" "agent_trigger_event" DEFAULT 'document_ready' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "origin" "document_origin" DEFAULT 'upload' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "document_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_triggers" ADD CONSTRAINT "agent_triggers_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_triggers" ADD CONSTRAINT "agent_triggers_org_member_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "public"."organization_members"("organization_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_runs_agent_document_uq" ON "agent_runs" USING btree ("agent_id","document_id") WHERE "agent_runs"."document_id" is not null;--> statement-breakpoint
CREATE INDEX "agent_runs_document_id_idx" ON "agent_runs" USING btree ("document_id");