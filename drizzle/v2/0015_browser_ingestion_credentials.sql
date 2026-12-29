CREATE TABLE "browser_ingestion_credential" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL REFERENCES "project"("id") ON DELETE CASCADE,
	"created_by" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
	"name" text NOT NULL,
	"environment" text NOT NULL CHECK ("environment" IN ('development', 'staging', 'production')),
	"key_prefix" text NOT NULL,
	"key_hash" text NOT NULL UNIQUE,
	"allowed_origins" jsonb NOT NULL CHECK (jsonb_typeof("allowed_origins") = 'array'),
	"rate_limit_per_minute" integer NOT NULL DEFAULT 60 CHECK ("rate_limit_per_minute" BETWEEN 1 AND 600),
	"daily_event_limit" integer NOT NULL DEFAULT 10000 CHECK ("daily_event_limit" BETWEEN 1 AND 1000000),
	"rate_window_started_at" timestamp NOT NULL DEFAULT now(),
	"rate_window_count" integer NOT NULL DEFAULT 0,
	"daily_window_started_at" timestamp NOT NULL DEFAULT now(),
	"daily_event_count" integer NOT NULL DEFAULT 0,
	"created_at" timestamp NOT NULL DEFAULT now(),
	"updated_at" timestamp NOT NULL DEFAULT now(),
	"last_used_at" timestamp,
	"revoked_at" timestamp
);
--> statement-breakpoint
CREATE INDEX "browser_ingestion_credential_project_idx" ON "browser_ingestion_credential" USING btree ("project_id");
--> statement-breakpoint
ALTER TABLE "v2_ingestion_batches" ADD COLUMN "browser_credential_id" text REFERENCES "browser_ingestion_credential"("id") ON DELETE SET NULL;
