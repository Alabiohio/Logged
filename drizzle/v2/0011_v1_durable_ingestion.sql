CREATE TABLE IF NOT EXISTS "v1_ingestion_queue" (
	"id" text PRIMARY KEY,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_token" text,
	"leased_at" timestamp,
	"lease_expires_at" timestamp,
	"enqueued_at" timestamp DEFAULT now() NOT NULL,
	"acked_at" timestamp,
	"last_error" text
);

CREATE INDEX IF NOT EXISTS "v1_ingestion_queue_status_lease_idx"
	ON "v1_ingestion_queue" ("status", "lease_expires_at");

CREATE INDEX IF NOT EXISTS "v1_ingestion_queue_status_token_idx"
	ON "v1_ingestion_queue" ("status", "lease_token");

CREATE INDEX IF NOT EXISTS "v1_ingestion_queue_enqueued_idx"
	ON "v1_ingestion_queue" ("enqueued_at");
