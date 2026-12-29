ALTER TABLE "subscriptions"
  ADD COLUMN IF NOT EXISTS "billing_amount" integer,
  ADD COLUMN IF NOT EXISTS "billing_currency" text,
  ADD COLUMN IF NOT EXISTS "billing_included_logs" integer;
--> statement-breakpoint
UPDATE "subscriptions" AS s
SET "billing_amount" = COALESCE(s."billing_amount", p."price"),
    "billing_currency" = COALESCE(s."billing_currency", p."currency"),
    "billing_included_logs" = COALESCE(s."billing_included_logs", p."included_logs")
FROM "plans" AS p
WHERE s."plan_id" = p."id"
  AND s."payment_provider" = 'paystack'
  AND p."price" > 0
  AND (
    s."billing_amount" IS NULL OR
    s."billing_currency" IS NULL OR
    s."billing_included_logs" IS NULL
  );
--> statement-breakpoint
INSERT INTO "settings" ("id", "key", "value", "updated_at")
SELECT
  'setting_legacy_payg_price_per_unit_ngn',
  'legacy_payg_price_per_unit_ngn',
  COALESCE((SELECT "value" FROM "settings" WHERE "key" = 'payg_price_per_unit'), '500'),
  now()
ON CONFLICT ("key") DO NOTHING;
--> statement-breakpoint
INSERT INTO "settings" ("id", "key", "value", "updated_at")
SELECT
  'setting_legacy_wallet_minimum_deposit_ngn',
  'legacy_wallet_minimum_deposit_ngn',
  COALESCE((SELECT "value" FROM "settings" WHERE "key" = 'minimum_wallet_deposit'), '2'),
  now()
ON CONFLICT ("key") DO NOTHING;
--> statement-breakpoint
UPDATE "plans"
SET "currency" = 'USD', "updated_at" = now()
WHERE "id" = 'free'
  AND NOT EXISTS (
    SELECT 1 FROM "settings" WHERE "key" = 'usd_billing_migration_applied'
  );
--> statement-breakpoint
UPDATE "plans"
SET "price" = 485,
    "currency" = 'USD',
    "included_logs" = 50000,
    "payg_enabled" = true,
    "updated_at" = now()
WHERE "id" = 'plus'
  AND NOT EXISTS (
    SELECT 1 FROM "settings" WHERE "key" = 'usd_billing_migration_applied'
  );
--> statement-breakpoint
UPDATE "plans"
SET "payg_enabled" = true, "updated_at" = now()
WHERE "id" = 'free'
  AND NOT EXISTS (
    SELECT 1 FROM "settings" WHERE "key" = 'usd_billing_migration_applied'
  );
--> statement-breakpoint
INSERT INTO "settings" ("id", "key", "value", "updated_at")
VALUES
  ('setting_payg_price_per_unit', 'payg_price_per_unit', '0.45', now()),
  ('setting_payg_logs_per_unit', 'payg_logs_per_unit', '10000', now()),
  ('setting_wallet_currency', 'wallet_currency', 'USD', now()),
  ('setting_minimum_wallet_deposit', 'minimum_wallet_deposit', '2', now())
ON CONFLICT ("key") DO NOTHING;
--> statement-breakpoint
UPDATE "settings"
SET "value" = '0.45', "updated_at" = now()
WHERE "key" = 'payg_price_per_unit'
  AND NOT EXISTS (
    SELECT 1 FROM "settings" WHERE "key" = 'usd_billing_migration_applied'
  );
--> statement-breakpoint
UPDATE "settings"
SET "value" = '10000', "updated_at" = now()
WHERE "key" = 'payg_logs_per_unit'
  AND NOT EXISTS (
    SELECT 1 FROM "settings" WHERE "key" = 'usd_billing_migration_applied'
  );
--> statement-breakpoint
UPDATE "settings"
SET "value" = 'USD', "updated_at" = now()
WHERE "key" = 'wallet_currency'
  AND NOT EXISTS (
    SELECT 1 FROM "settings" WHERE "key" = 'usd_billing_migration_applied'
  );
--> statement-breakpoint
UPDATE "settings"
SET "value" = '2', "updated_at" = now()
WHERE "key" = 'minimum_wallet_deposit'
  AND NOT EXISTS (
    SELECT 1 FROM "settings" WHERE "key" = 'usd_billing_migration_applied'
  );
--> statement-breakpoint
INSERT INTO "settings" ("id", "key", "value", "updated_at")
VALUES ('setting_payment_provider', 'payment_provider', 'flutterwave', now())
ON CONFLICT ("key") DO UPDATE
SET "value" = 'flutterwave', "updated_at" = now()
WHERE NOT EXISTS (
  SELECT 1 FROM "settings" WHERE "key" = 'usd_billing_migration_applied'
);
--> statement-breakpoint
ALTER TABLE "payg_usage"
  ALTER COLUMN "amount" TYPE numeric(12, 2)
  USING "amount"::numeric(12, 2);
--> statement-breakpoint
DROP INDEX IF EXISTS "wallet_accounts_user_id_idx";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "wallet_accounts_user_currency_idx"
  ON "wallet_accounts" ("user_id", "currency");
--> statement-breakpoint
ALTER TABLE "wallet_accounts" ALTER COLUMN "currency" SET DEFAULT 'USD';
--> statement-breakpoint
ALTER TABLE "wallet_transactions" ALTER COLUMN "currency" SET DEFAULT 'USD';
--> statement-breakpoint
ALTER TABLE "payg_usage" ALTER COLUMN "currency" SET DEFAULT 'USD';
--> statement-breakpoint
ALTER TABLE "plans" ALTER COLUMN "currency" SET DEFAULT 'USD';
--> statement-breakpoint
INSERT INTO "settings" ("id", "key", "value", "updated_at")
VALUES ('setting_usd_billing_migration_applied', 'usd_billing_migration_applied', 'true', now())
ON CONFLICT ("key") DO NOTHING;
