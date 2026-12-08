CREATE TYPE "public"."document_failure_reason" AS ENUM('unreadable_file', 'no_text', 'too_much_text', 'processing_error');--> statement-breakpoint
CREATE TABLE "document_chunks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"document_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"content" text NOT NULL,
	"section" text,
	"page" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "failure_reason" "document_failure_reason";--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "processing_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Moved up by hand: the foreign key below needs this constraint to exist.
ALTER TABLE "documents" ADD CONSTRAINT "documents_id_workspace_org_uq" UNIQUE("id","workspace_id","organization_id");--> statement-breakpoint
ALTER TABLE "document_chunks" ADD CONSTRAINT "document_chunks_document_same_workspace_fk" FOREIGN KEY ("document_id","workspace_id","organization_id") REFERENCES "public"."documents"("id","workspace_id","organization_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "document_chunks_document_position_uq" ON "document_chunks" USING btree ("document_id","position");--> statement-breakpoint
CREATE INDEX "document_chunks_workspace_id_idx" ON "document_chunks" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "documents_unfinished_idx" ON "documents" USING btree ("updated_at") WHERE "documents"."status" in ('uploaded', 'processing');