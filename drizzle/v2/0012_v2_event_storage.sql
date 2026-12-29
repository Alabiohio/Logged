ALTER TABLE "log" ADD COLUMN IF NOT EXISTS "event_id" text;
--> statement-breakpoint
ALTER TABLE "log" ADD COLUMN IF NOT EXISTS "tags" text;
--> statement-breakpoint
ALTER TABLE "log" ADD COLUMN IF NOT EXISTS "contexts" text;
--> statement-breakpoint
ALTER TABLE "log" ADD COLUMN IF NOT EXISTS "release" text;
--> statement-breakpoint
ALTER TABLE "log" ADD COLUMN IF NOT EXISTS "server_name" text;
--> statement-breakpoint
ALTER TABLE "log" ADD COLUMN IF NOT EXISTS "trace_id" text;
--> statement-breakpoint
ALTER TABLE "log" ADD COLUMN IF NOT EXISTS "span_id" text;
--> statement-breakpoint
ALTER TABLE "log" ADD COLUMN IF NOT EXISTS "transaction" text;
--> statement-breakpoint
ALTER TABLE "log" ADD COLUMN IF NOT EXISTS "exception" text;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "log_project_event_id_unique_idx"
	ON "log" ("project_id", "event_id");
