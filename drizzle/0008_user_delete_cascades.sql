ALTER TABLE "account" DROP CONSTRAINT "account_user_id_user_id_fk";
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

ALTER TABLE "session" DROP CONSTRAINT "session_user_id_user_id_fk";
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

ALTER TABLE "project" DROP CONSTRAINT "project_user_id_user_id_fk";
ALTER TABLE "project" ADD CONSTRAINT "project_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

ALTER TABLE "feedback" DROP CONSTRAINT "feedback_user_id_user_id_fk";
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

ALTER TABLE "subscriptions" DROP CONSTRAINT "subscriptions_user_id_user_id_fk";
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

ALTER TABLE "wallet_accounts" DROP CONSTRAINT "wallet_accounts_user_id_user_id_fk";
ALTER TABLE "wallet_accounts" ADD CONSTRAINT "wallet_accounts_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

ALTER TABLE "wallet_transactions" DROP CONSTRAINT "wallet_transactions_wallet_id_wallet_accounts_id_fk";
ALTER TABLE "wallet_transactions" ADD CONSTRAINT "wallet_transactions_wallet_id_wallet_accounts_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "public"."wallet_accounts"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "wallet_transactions" DROP CONSTRAINT "wallet_transactions_user_id_user_id_fk";
ALTER TABLE "wallet_transactions" ADD CONSTRAINT "wallet_transactions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

ALTER TABLE "usage" DROP CONSTRAINT "usage_user_id_user_id_fk";
ALTER TABLE "usage" ADD CONSTRAINT "usage_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

ALTER TABLE "payg_usage" DROP CONSTRAINT "payg_usage_user_id_user_id_fk";
ALTER TABLE "payg_usage" ADD CONSTRAINT "payg_usage_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "payg_usage" DROP CONSTRAINT "payg_usage_subscription_id_subscriptions_id_fk";
ALTER TABLE "payg_usage" ADD CONSTRAINT "payg_usage_subscription_id_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."subscriptions"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

ALTER TABLE "billing_events" DROP CONSTRAINT "billing_events_user_id_user_id_fk";
ALTER TABLE "billing_events" ADD CONSTRAINT "billing_events_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
