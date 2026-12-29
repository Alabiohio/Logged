import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { billingEvents, plans, subscriptions, users } from "@/db/schema";
import { getPaymentProvider } from "@/lib/billing/providers";
import { getBillingPeriodEnd, toCurrencyMinorUnits } from "@/lib/billing/config";
import { fromWalletAmountUnits } from "@/lib/billing/wallet-amounts";
import { db } from "@/lib/db";
import { setSubscriptionPlan } from "@/lib/billing/subscription";
import { syncUserProjectLimits } from "@/lib/billing/entitlements";
import { creditWalletDeposit } from "@/lib/billing/wallet";
import { sendPaygDepositEmail, sendSubscriptionPaymentEmail } from "@/lib/email";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function POST(request: Request) {
  try {
    const rawBody = await request.text();
    const provider = await getPaymentProvider("flutterwave");
    const signature = request.headers.get("verif-hash");
    if (!provider.verifyWebhookSignature(rawBody, signature)) {
      console.warn("Flutterwave webhook signature verification failed.");
      return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
    }

    const parsedEvent = provider.parseWebhookEvent(rawBody);
    const payload = parsedEvent.raw;
    if (!isRecord(payload) || !isRecord(payload.data)) {
      return NextResponse.json({ error: "Invalid event payload" }, { status: 400 });
    }
    const data = payload.data;
    const existing = await db
      .select({ id: billingEvents.id, processedAt: billingEvents.processedAt })
      .from(billingEvents)
      .where(eq(billingEvents.providerEventId, parsedEvent.providerEventId))
      .limit(1);
    if (existing[0]?.processedAt) {
      return NextResponse.json({ status: true, message: "Event already processed" });
    }

    let userId: string | null = parsedEvent.userId || null;
    const customer = isRecord(data.customer) ? data.customer : null;
    if (!userId && typeof customer?.email === "string") {
      const [user] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, customer.email))
        .limit(1);
      userId = user?.id ?? null;
    }

    const eventLogId = existing[0]?.id ?? uuidv4();
    if (!existing[0]) {
      await db.insert(billingEvents).values({
        id: eventLogId,
        userId,
        eventType: parsedEvent.eventType,
        provider: provider.name,
        providerEventId: parsedEvent.providerEventId,
        payload: rawBody,
        createdAt: new Date(),
      });
    }

    if (parsedEvent.eventType.startsWith("subscription.") && parsedEvent.subscriptionCode) {
      if (parsedEvent.eventType === "subscription.cancelled") {
        await db
          .update(subscriptions)
          .set({ cancelAtPeriodEnd: true, updatedAt: new Date() })
          .where(and(
            eq(subscriptions.paymentProvider, provider.name),
            eq(subscriptions.flutterwaveSubscriptionId, parsedEvent.subscriptionCode),
          ));
      } else if (parsedEvent.customerCode) {
        await db
          .update(subscriptions)
          .set({ flutterwaveSubscriptionId: parsedEvent.subscriptionCode, updatedAt: new Date() })
          .where(and(
            eq(subscriptions.paymentProvider, provider.name),
            eq(subscriptions.flutterwaveCustomerId, parsedEvent.customerCode),
          ));
      }
    }

    if (
      userId &&
      parsedEvent.eventType === "charge.completed" &&
      data.status === "successful" &&
      typeof data.amount === "number" &&
      typeof data.currency === "string"
    ) {
      const amountMinor = toCurrencyMinorUnits(data.amount, data.currency);
      const metadata = parsedEvent.metadata ?? {};
      const reference = typeof data.tx_ref === "string" ? data.tx_ref : null;

      if (metadata.type === "wallet_deposit") {
        const depositAmount = Number(metadata.amount);
        if (
          Number.isFinite(depositAmount) &&
          depositAmount > 0 &&
          reference &&
          toCurrencyMinorUnits(depositAmount, data.currency) === amountMinor
        ) {
          const walletTransaction = await creditWalletDeposit({
            userId,
            amount: depositAmount,
            currency: data.currency,
            provider: provider.name,
            providerReference: reference,
            idempotencyKey: `deposit:${provider.name}:${reference}`,
          });
          const [user] = await db
            .select({ email: users.email, name: users.name })
            .from(users)
            .where(eq(users.id, userId))
            .limit(1);
          if (user) {
            await sendPaygDepositEmail({
              to: user.email,
              userName: user.name || "there",
              amount: depositAmount,
              currency: walletTransaction.currency,
              balanceAfter: fromWalletAmountUnits(walletTransaction.balanceAfter, walletTransaction.currency),
              idempotencyKey: `payg-deposit-email-${reference}`,
            });
          }
        } else {
          console.error(`Ignoring Flutterwave wallet charge with mismatched amount: ${parsedEvent.providerEventId}`);
        }
      } else {
        let planId = typeof metadata.planId === "string" ? metadata.planId : null;
        if (!planId && parsedEvent.subscriptionCode) {
          const [currentSubscription] = await db
            .select({ planId: subscriptions.planId })
            .from(subscriptions)
            .where(and(
              eq(subscriptions.userId, userId),
              eq(subscriptions.paymentProvider, provider.name),
              eq(subscriptions.flutterwaveSubscriptionId, parsedEvent.subscriptionCode),
            ))
            .limit(1);
          planId = currentSubscription?.planId ?? null;
        }
        if (!planId && parsedEvent.customerCode) {
          const [currentSubscription] = await db
            .select({ planId: subscriptions.planId })
            .from(subscriptions)
            .where(and(
              eq(subscriptions.userId, userId),
              eq(subscriptions.paymentProvider, provider.name),
              eq(subscriptions.flutterwaveCustomerId, parsedEvent.customerCode),
            ))
            .limit(1);
          planId = currentSubscription?.planId ?? null;
        }

        if (planId) {
          const [plan] = await db
            .select()
            .from(plans)
            .where(eq(plans.id, planId))
            .limit(1);
          if (plan && plan.price > 0 && plan.currency.toUpperCase() === data.currency.toUpperCase()) {
            const interval = typeof metadata.interval === "string" ? metadata.interval : plan.interval;
            const expectedAmount = typeof metadata.planPrice === "number" ? metadata.planPrice : plan.price;
            if (interval && expectedAmount === amountMinor && reference) {
              const periodStart = new Date();
              await setSubscriptionPlan(userId, plan.id, {
                provider: provider.name,
                customerCode: parsedEvent.customerCode,
                subscriptionCode: parsedEvent.subscriptionCode,
                planCode: parsedEvent.planCode,
                authorizationCode: parsedEvent.authorizationCode,
                billingAmount: expectedAmount,
                billingCurrency: data.currency,
                billingIncludedLogs: plan.includedLogs,
                periodStart,
                periodEnd: getBillingPeriodEnd(periodStart, interval),
              });
              await syncUserProjectLimits(userId, { restoreWithinPlanLimit: true });

              const [user] = await db
                .select({ email: users.email, name: users.name })
                .from(users)
                .where(eq(users.id, userId))
                .limit(1);
              if (user) {
                await sendSubscriptionPaymentEmail({
                  to: user.email,
                  userName: user.name || "there",
                  planName: plan.displayName,
                  amount: plan.price,
                  currency: plan.currency,
                  interval,
                  transactionReference: reference,
                  idempotencyKey: `subscription-payment-email-${reference}`,
                });
              }
            } else {
              console.error(`Ignoring Flutterwave plan charge with mismatched amount or interval: ${parsedEvent.providerEventId}`);
            }
          }
        }
      }
    }

    await db
      .update(billingEvents)
      .set({ processedAt: new Date() })
      .where(eq(billingEvents.id, eventLogId));

    return NextResponse.json({ status: true, message: "Webhook processed successfully" });
  } catch (error) {
    console.error("Flutterwave webhook error:", error);
    return NextResponse.json({ status: false, error: "Internal processing error" }, { status: 200 });
  }
}
