CREATE TABLE IF NOT EXISTS "payment_refunds" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "source_event_id" text NOT NULL,
  "provider_transaction_id" text NOT NULL,
  "provider_reference" text NOT NULL,
  "payment_type" text NOT NULL,
  "amount" integer NOT NULL CHECK ("amount" > 0),
  "currency" text NOT NULL,
  "reason" text NOT NULL,
  "status" text NOT NULL,
  "provider_status" text,
  "provider_refund_id" text,
  "idempotency_key" text NOT NULL,
  "initiated_by" text NOT NULL,
  "wallet_transaction_id" text REFERENCES "wallet_transactions"("id") ON DELETE SET NULL,
  "initiated_email_sent_at" timestamp,
  "final_email_sent_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "payment_refunds_idempotency_idx"
  ON "payment_refunds" ("idempotency_key");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "payment_refunds_provider_refund_id_idx"
  ON "payment_refunds" ("provider_refund_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "payment_refunds_source_event_id_idx"
  ON "payment_refunds" ("source_event_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "payment_refunds_provider_transaction_id_idx"
  ON "payment_refunds" ("provider_transaction_id");
