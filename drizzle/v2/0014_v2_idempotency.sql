CREATE TABLE IF NOT EXISTS "v2_idempotency_reservations" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL REFERENCES "project"("id") ON DELETE CASCADE,
	"endpoint" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"body_hash" text NOT NULL,
	"response" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "v2_idempotency_project_endpoint_key_unique_idx"
	ON "v2_idempotency_reservations" ("project_id", "endpoint", "idempotency_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "v2_idempotency_expiry_idx"
	ON "v2_idempotency_reservations" ("expires_at");
