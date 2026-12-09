-- Added by hand. Chunks saved before this migration have no vectors, and the column below
-- cannot be NOT NULL while they exist. Remove them and send their documents back to the
-- start: the worker's sweep processes them again, embeddings included.
DELETE FROM "document_chunks";--> statement-breakpoint
UPDATE "documents" SET "status" = 'uploaded', "processing_attempts" = 0, "failure_reason" = NULL WHERE "status" IN ('ready', 'processing');--> statement-breakpoint
ALTER TABLE "document_chunks" ADD COLUMN "embedding" vector(768) NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "embedding_model" text;--> statement-breakpoint
CREATE INDEX "document_chunks_embedding_idx" ON "document_chunks" USING hnsw ("embedding" vector_cosine_ops);
