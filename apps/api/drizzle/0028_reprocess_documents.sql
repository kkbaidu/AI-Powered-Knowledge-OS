DROP INDEX "document_chunks_document_position_uq";--> statement-breakpoint
ALTER TABLE "document_chunks" ADD COLUMN "replaced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "reader_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "reprocess_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "reprocess_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "reprocess_failure" "document_failure_reason";--> statement-breakpoint
CREATE INDEX "document_chunks_replaced_idx" ON "document_chunks" USING btree ("replaced_at") WHERE "document_chunks"."replaced_at" is not null;--> statement-breakpoint
CREATE INDEX "documents_reprocess_idx" ON "documents" USING btree ("updated_at") WHERE "documents"."reprocess_requested_at" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "document_chunks_document_position_uq" ON "document_chunks" USING btree ("document_id","position") WHERE "document_chunks"."replaced_at" is null;