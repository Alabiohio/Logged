ALTER TABLE "subscriptions"
  ADD COLUMN IF NOT EXISTS "payment_provider" text NOT NULL DEFAULT 'paystack';
--> statement-breakpoint
ALTER TABLE "subscriptions"
  ADD COLUMN IF NOT EXISTS "flutterwave_customer_id" text,
  ADD COLUMN IF NOT EXISTS "flutterwave_subscription_id" text,
  ADD COLUMN IF NOT EXISTS "flutterwave_card_token" text,
  ADD COLUMN IF NOT EXISTS "paystack_authorization_code" text;
--> statement-breakpoint
ALTER TABLE "payg_usage"
  ADD COLUMN IF NOT EXISTS "provider_ref" text;
--> statement-breakpoint
UPDATE "payg_usage"
SET "provider_ref" = "paystack_ref"
WHERE "provider_ref" IS NULL AND "paystack_ref" IS NOT NULL;
--> statement-breakpoint
INSERT INTO "settings" ("id", "key", "value", "updated_at")
VALUES ('setting_payment_provider', 'payment_provider', 'flutterwave', now())
ON CONFLICT ("key") DO NOTHING;
--> statement-breakpoint
UPDATE "settings"
SET "value" = 'flutterwave', "updated_at" = now()
WHERE "key" = 'payment_provider'
  AND NOT EXISTS (
    SELECT 1 FROM "settings" WHERE "key" = 'flutterwave_billing_migration_applied'
  );
--> statement-breakpoint
INSERT INTO "settings" ("id", "key", "value", "updated_at")
VALUES ('setting_flutterwave_billing_migration_applied', 'flutterwave_billing_migration_applied', 'true', now())
ON CONFLICT ("key") DO NOTHING;
