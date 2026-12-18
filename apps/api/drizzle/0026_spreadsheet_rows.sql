CREATE TABLE "calculations" (
	"message_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"chunk_id" uuid NOT NULL,
	"calculation" jsonb NOT NULL,
	CONSTRAINT "calculations_message_id_number_pk" PRIMARY KEY("message_id","number")
);
--> statement-breakpoint
ALTER TABLE "document_chunks" ADD COLUMN "rows" jsonb;--> statement-breakpoint
ALTER TABLE "calculations" ADD CONSTRAINT "calculations_chunk_id_document_chunks_id_fk" FOREIGN KEY ("chunk_id") REFERENCES "public"."document_chunks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calculations" ADD CONSTRAINT "calculations_citation_fk" FOREIGN KEY ("message_id","number") REFERENCES "public"."citations"("message_id","number") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "calculations_chunk_id_idx" ON "calculations" USING btree ("chunk_id");