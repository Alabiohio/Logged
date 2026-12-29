CREATE TABLE IF NOT EXISTS "v2_ingestion_batches" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL REFERENCES "project"("id") ON DELETE CASCADE,
	"user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
	"api_key_id" text,
	"request_id" text NOT NULL,
	"body_hash" text NOT NULL,
	"payload" jsonb NOT NULL,
	"accepted_count" integer NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp DEFAULT now() NOT NULL,
	"lease_owner" text,
	"lease_token" text,
	"lease_expires_at" timestamp,
	"received_at" timestamp DEFAULT now() NOT NULL,
	"enqueued_at" timestamp DEFAULT now() NOT NULL,
	"acknowledged_at" timestamp,
	"dead_lettered_at" timestamp,
	"last_error" text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "v2_ingestion_batches_queue_idx"
	ON "v2_ingestion_batches" ("status", "available_at", "enqueued_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "v2_ingestion_batches_lease_idx"
	ON "v2_ingestion_batches" ("status", "lease_expires_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "v2_event_reservations" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL REFERENCES "project"("id") ON DELETE CASCADE,
	"event_id" text NOT NULL,
	"log_id" text NOT NULL,
	"batch_id" text REFERENCES "v2_ingestion_batches"("id") ON DELETE SET NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"completed_at" timestamp
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "v2_event_reservations_project_event_unique_idx"
	ON "v2_event_reservations" ("project_id", "event_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "v2_event_reservations_batch_idx"
	ON "v2_event_reservations" ("batch_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "v2_worker_heartbeats" (
	"worker_id" text PRIMARY KEY,
	"started_at" timestamp NOT NULL,
	"heartbeat_at" timestamp NOT NULL,
	"processed_batches" integer DEFAULT 0 NOT NULL,
	"failed_batches" integer DEFAULT 0 NOT NULL,
	"last_error" text
);
