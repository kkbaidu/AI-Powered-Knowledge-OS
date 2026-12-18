CREATE TYPE "public"."date_extraction_failure" AS ENUM('too_long', 'processing_error');--> statement-breakpoint
CREATE TYPE "public"."date_extraction_status" AS ENUM('queued', 'reading', 'ready', 'failed');--> statement-breakpoint
CREATE TYPE "public"."event_confidence" AS ENUM('high', 'medium', 'low');--> statement-breakpoint
CREATE TYPE "public"."proposed_event_status" AS ENUM('proposed', 'approved', 'dismissed');--> statement-breakpoint
CREATE TABLE "date_extractions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"status" date_extraction_status DEFAULT 'queued' NOT NULL,
	"failure_reason" date_extraction_failure,
	"time_zone" text NOT NULL,
	"term_start" date,
	"term_end" date,
	"attempts" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone,
	"dropped" integer DEFAULT 0 NOT NULL,
	"model" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "date_extractions_document_user_uq" UNIQUE("document_id","user_id"),
	CONSTRAINT "date_extractions_failure_only_failed" CHECK (("date_extractions"."status" = 'failed') = ("date_extractions"."failure_reason" is not null))
);
--> statement-breakpoint
CREATE TABLE "proposed_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"extraction_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"title" text NOT NULL,
	"date" date,
	"weekday" smallint,
	"repeats_weekly" boolean DEFAULT false NOT NULL,
	"end_date" date,
	"start_time" time,
	"end_time" time,
	"location" text,
	"chunk_id" uuid,
	"quote" text NOT NULL,
	"confidence" "event_confidence" NOT NULL,
	"status" "proposed_event_status" DEFAULT 'proposed' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "proposed_events_has_a_day" CHECK ("proposed_events"."date" is not null or "proposed_events"."weekday" is not null),
	CONSTRAINT "proposed_events_weekday_range" CHECK ("proposed_events"."weekday" is null or "proposed_events"."weekday" between 1 and 7),
	CONSTRAINT "proposed_events_weekday_repeats" CHECK ("proposed_events"."weekday" is null or "proposed_events"."repeats_weekly"),
	CONSTRAINT "proposed_events_end_after_start" CHECK ("proposed_events"."end_time" is null or ("proposed_events"."start_time" is not null and "proposed_events"."end_time" > "proposed_events"."start_time")),
	CONSTRAINT "proposed_events_end_date_after" CHECK ("proposed_events"."end_date" is null or ("proposed_events"."date" is not null and "proposed_events"."end_date" >= "proposed_events"."date"))
);
--> statement-breakpoint
ALTER TABLE "date_extractions" ADD CONSTRAINT "date_extractions_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "date_extractions" ADD CONSTRAINT "date_extractions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposed_events" ADD CONSTRAINT "proposed_events_extraction_id_date_extractions_id_fk" FOREIGN KEY ("extraction_id") REFERENCES "public"."date_extractions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposed_events" ADD CONSTRAINT "proposed_events_chunk_id_document_chunks_id_fk" FOREIGN KEY ("chunk_id") REFERENCES "public"."document_chunks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "date_extractions_user_idx" ON "date_extractions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "date_extractions_due_idx" ON "date_extractions" USING btree ("started_at") WHERE "date_extractions"."status" in ('queued', 'reading');--> statement-breakpoint
CREATE INDEX "proposed_events_extraction_idx" ON "proposed_events" USING btree ("extraction_id","position");