CREATE TYPE "public"."calendar_connection_status" AS ENUM('active', 'needs_reconnect');--> statement-breakpoint
CREATE TABLE "calendar_connections" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"google_email" text NOT NULL,
	"refresh_token" text NOT NULL,
	"status" "calendar_connection_status" DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "date_extractions" ADD COLUMN "google_calendar_id" text;--> statement-breakpoint
ALTER TABLE "date_extractions" ADD COLUMN "google_calendar_account" text;--> statement-breakpoint
ALTER TABLE "date_extractions" ADD COLUMN "google_synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "date_extractions" ADD COLUMN "google_sync_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "calendar_connections" ADD CONSTRAINT "calendar_connections_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;