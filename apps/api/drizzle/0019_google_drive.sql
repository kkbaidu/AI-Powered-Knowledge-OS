CREATE TYPE "public"."drive_connection_status" AS ENUM('choosing_folder', 'active', 'needs_reconnect');--> statement-breakpoint
CREATE TYPE "public"."drive_file_skip" AS ENUM('unsupported_type', 'too_large', 'duplicate', 'download_failed');--> statement-breakpoint
ALTER TYPE "public"."document_origin" ADD VALUE 'google_drive';--> statement-breakpoint
CREATE TABLE "drive_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"connected_by" uuid,
	"google_email" text NOT NULL,
	"refresh_token" text NOT NULL,
	"folder_id" text,
	"folder_name" text,
	"status" "drive_connection_status" DEFAULT 'choosing_folder' NOT NULL,
	"last_error" text,
	"last_synced_at" timestamp with time zone,
	"sync_requested_at" timestamp with time zone,
	"sync_started_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "drive_files" (
	"connection_id" uuid NOT NULL,
	"file_id" text NOT NULL,
	"name" text NOT NULL,
	"mime_type" text NOT NULL,
	"content_key" text,
	"size_bytes" integer,
	"document_id" uuid,
	"skipped" "drive_file_skip",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "drive_files_connection_id_file_id_pk" PRIMARY KEY("connection_id","file_id")
);
--> statement-breakpoint
ALTER TABLE "drive_connections" ADD CONSTRAINT "drive_connections_connected_by_users_id_fk" FOREIGN KEY ("connected_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drive_connections" ADD CONSTRAINT "drive_connections_workspace_same_org_fk" FOREIGN KEY ("workspace_id","organization_id") REFERENCES "public"."workspaces"("id","organization_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drive_files" ADD CONSTRAINT "drive_files_connection_id_drive_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."drive_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drive_files" ADD CONSTRAINT "drive_files_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "drive_connections_workspace_uq" ON "drive_connections" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "drive_connections_due_idx" ON "drive_connections" USING btree ("last_synced_at") WHERE "drive_connections"."status" = 'active';--> statement-breakpoint
CREATE INDEX "drive_files_document_id_idx" ON "drive_files" USING btree ("document_id");