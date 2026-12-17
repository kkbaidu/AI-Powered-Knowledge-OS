-- PDFs that failed for having no text may be scans, which Atlas now reads (ADR-048).
-- Back to "uploaded" with a clean slate: the worker's sweep queues them within minutes.
-- updated_at is left alone, so the sweep sees them as long-untouched, not just changed.
UPDATE "documents"
SET "status" = 'uploaded', "failure_reason" = NULL, "processing_attempts" = 0
WHERE "status" = 'failed' AND "failure_reason" = 'no_text' AND "mime_type" = 'application/pdf';
