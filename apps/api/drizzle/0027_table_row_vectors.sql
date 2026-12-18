CREATE TABLE "chunk_row_vectors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chunk_id" uuid NOT NULL,
	"embedding" vector(768) NOT NULL
);
--> statement-breakpoint
ALTER TABLE "chunk_row_vectors" ADD CONSTRAINT "chunk_row_vectors_chunk_id_document_chunks_id_fk" FOREIGN KEY ("chunk_id") REFERENCES "public"."document_chunks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chunk_row_vectors_chunk_id_idx" ON "chunk_row_vectors" USING btree ("chunk_id");--> statement-breakpoint
CREATE INDEX "chunk_row_vectors_embedding_idx" ON "chunk_row_vectors" USING hnsw ("embedding" vector_cosine_ops);