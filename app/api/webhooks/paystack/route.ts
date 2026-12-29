import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { billingEvents, plans, subscriptions, users } from "@/db/schema";
import { setSubscriptionPlan, expireSubscription } from "@/lib/billing/subscription";
import { syncUserProjectLimits } from "@/lib/billing/entitlements";
import { getPaymentProvider } from "@/lib/billing/providers";
import { creditWalletDeposit } from "@/lib/billing/wallet";
import { sendPaygDepositEmail, sendSubscriptionPaymentEmail } from "@/lib/email";
import { fromCurrencyMinorUnits, getBillingPeriodEnd } from "@/lib/billing/config";
import { fromWalletAmountUnits } from "@/lib/billing/wallet-amounts";
import { getPaystackPlanCode } from "@/lib/billing/paystack-plan-code";
import { and, eq, gt, inArray } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import crypto from "crypto";

async function applyPlanPayment(
  userId: string,
  planId: string,
  interval?: string,
  paymentDetails?: {
    provider?: string;
    customerCode?: string;
    subscriptionCode?: string;
    planCode?: string;
    authorizationCode?: string;
    billingAmount?: number;
    billingCurrency?: string;
    billingIncludedLogs?: number;
  }
) {
  const [plan] = await db.select().from(plans).where(eq(plans.id, planId)).limit(1);
  const billingInterval = interval || plan?.interval;
  if (!plan || plan.price <= 0 || !billingInterval) {
    console.warn(`Ignoring payment for missing or invalid plan "${planId}".`);
    return false;
  }

  const periodStart = new Date();
  await setSubscriptionPlan(userId, plan.id, {
    ...paymentDetails,
    periodStart,
    periodEnd: getBillingPeriodEnd(periodStart, billingInterval),
  });
  await syncUserProjectLimits(userId, { restoreWithinPlanLimit: true });
  return true;
}

export async function POST(request: NextRequest) {
  try {
    const rawBody = await request.text();
    const signature = request.headers.get("x-paystack-signature");
    const provider = await getPaymentProvider("paystack");

    // Paystack signs webhooks with your Secret Key (HMAC-SHA512)
    const webhookSecret = process.env.PAYSTACK_SECRET_KEY;

    // Verify HMAC signature with Secret Key
    if (!webhookSecret || !signature) {
      console.warn("Paystack webhook: PAYSTACK_SECRET_KEY not set or signature missing");
      return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
    }
    const expectedHash = crypto.createHmac("sha512", webhookSecret).update(rawBody).digest("hex");
    if (expectedHash !== signature) {
      console.warn("Paystack webhook signature verification failed");
      return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
    }

    void provider; // provider still used below for parseWebhookEvent
    const parsedEvent = provider.parseWebhookEvent(rawBody);
    const { eventType, providerEventId } = parsedEvent;

    // 1. Duplicate check
    const existingEvent = await db
      .select()
      .from(billingEvents)
      .where(eq(billingEvents.providerEventId, providerEventId))
      .limit(1);

    if (existingEvent.length > 0) {
      console.log(`Duplicate Paystack webhook event ignored: ${providerEventId}`);
      return NextResponse.json({ status: true, message: "Event already processed" }, { status: 200 });
    }

    // Identify user
    let userId: string | null = parsedEvent.userId || null;
    const rawData = (parsedEvent.raw as { data?: { customer?: { email?: string } } })?.data;
    if (!userId && rawData?.customer?.email) {
      const u = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, rawData.customer.email))
        .limit(1);
      if (u.length > 0) {
        userId = u[0].id;
      }
    }

    // Insert billing_events audit log record
    const eventLogId = uuidv4();
    await db.insert(billingEvents).values({
      id: eventLogId,
      userId,
      eventType,
      provider: provider.name,
      providerEventId,
      payload: rawBody,
      createdAt: new Date(),
    });

    // 2. Process event actions
    if (userId) {
      switch (eventType) {
        case "charge.success": {
          if (parsedEvent.metadata?.type === "wallet_deposit") {
            const providerReference = (parsedEvent.raw as { data?: { reference?: string } })?.data?.reference;
            const metadataAmount = Number(parsedEvent.metadata.amount);
            const rawData = (parsedEvent.raw as {
              data?: { amount?: number; currency?: string };
            })?.data;
            const currency = typeof rawData?.currency === "string"
              ? rawData.currency
              : typeof parsedEvent.metadata.currency === "string"
                ? parsedEvent.metadata.currency
                : "NGN";
            const amount = Number.isFinite(metadataAmount) && metadataAmount > 0
              ? metadataAmount
              : typeof rawData?.amount === "number"
                ? fromCurrencyMinorUnits(rawData.amount, currency)
                : 0;

            if (amount > 0 && providerReference) {
              const walletTransaction = await creditWalletDeposit({
                userId,
                amount,
                currency,
                provider: provider.name,
                providerReference,
                idempotencyKey: `deposit:${provider.name}:${providerReference}`,
              });
              try {
                const [user] = await db
                  .select({ email: users.email, name: users.name })
                  .from(users)
                  .where(eq(users.id, userId))
                  .limit(1);
                if (user) {
                  await sendPaygDepositEmail({
                    to: user.email,
                    userName: user.name || "there",
                    amount,
                    currency: walletTransaction.currency,
                    balanceAfter: fromWalletAmountUnits(walletTransaction.balanceAfter, walletTransaction.currency),
                    idempotencyKey: `payg-deposit-email-${providerReference}`,
                  });
                } else {
                  console.error(`Unable to send PAYG deposit email: user ${userId} was not found.`);
                }
              } catch (error) {
                console.error(`Failed to send PAYG deposit email for ${providerReference}:`, error);
              }
            }
            break;
          }

          if (
            parsedEvent.metadata?.userId === userId &&
            typeof parsedEvent.metadata.planId === "string"
          ) {
            const interval = typeof parsedEvent.metadata.interval === "string"
              ? parsedEvent.metadata.interval
              : undefined;
            const rawChargeData = (parsedEvent.raw as {
              data?: { amount?: number; currency?: string };
            })?.data;
            const applied = await applyPlanPayment(userId, parsedEvent.metadata.planId, interval, {
              provider: provider.name,
              customerCode: parsedEvent.customerCode,
              subscriptionCode: parsedEvent.subscriptionCode,
              planCode: parsedEvent.planCode,
              authorizationCode: parsedEvent.authorizationCode,
              billingAmount: typeof parsedEvent.metadata.planPrice === "number"
                ? parsedEvent.metadata.planPrice
                : rawChargeData?.amount,
              billingCurrency: typeof parsedEvent.metadata.currency === "string"
                ? parsedEvent.metadata.currency
                : rawChargeData?.currency,
              billingIncludedLogs: typeof parsedEvent.metadata.includedLogs === "number"
                ? parsedEvent.metadata.includedLogs
                : undefined,
            });
            const reference = (parsedEvent.raw as { data?: { reference?: string } })?.data?.reference;
            if (applied && reference) {
              try {
                const [user] = await db
                  .select({ email: users.email, name: users.name })
                  .from(users)
                  .where(eq(users.id, userId))
                  .limit(1);
                const [paidPlan] = await db
                  .select({
                    displayName: plans.displayName,
                    price: plans.price,
                    currency: plans.currency,
                    interval: plans.interval,
                  })
                  .from(plans)
                  .where(eq(plans.id, parsedEvent.metadata.planId))
                  .limit(1);
                if (user && paidPlan) {
                  await sendSubscriptionPaymentEmail({
                    to: user.email,
                    userName: user.name || "there",
                    planName: paidPlan.displayName,
                    amount: typeof parsedEvent.metadata.planPrice === "number"
                      ? parsedEvent.metadata.planPrice
                      : paidPlan.price,
                    currency: typeof parsedEvent.metadata.currency === "string"
                      ? parsedEvent.metadata.currency
                      : paidPlan.currency,
                    interval: typeof parsedEvent.metadata.interval === "string"
                      ? parsedEvent.metadata.interval
                      : paidPlan.interval ?? undefined,
                    transactionReference: reference,
                    idempotencyKey: `subscription-payment-email-${reference}`,
                  });
                } else {
                  console.error(`Unable to send subscription payment email for ${reference}: user or plan was not found.`);
                }
              } catch (error) {
                console.error(`Failed to send subscription payment email for ${reference}:`, error);
              }
            }
          } else {
            console.info(`Ignoring Paystack charge.success without plan metadata: ${providerEventId}`);
          }
          break;
        }

        case "subscription.create": {
          if (
            parsedEvent.metadata?.userId !== userId ||
            typeof parsedEvent.metadata.planId !== "string"
          ) {
            if (parsedEvent.subscriptionCode && parsedEvent.customerCode) {
              const [currentSubscription] = await db
                .select({
                  id: subscriptions.id,
                  planName: plans.name,
                  paystackCustomerCode: subscriptions.paystackCustomerCode,
                })
                .from(subscriptions)
                .innerJoin(plans, eq(subscriptions.planId, plans.id))
                .where(eq(subscriptions.userId, userId))
                .limit(1);

              const expectedPlanCode = currentSubscription
                ? getPaystackPlanCode(currentSubscription.planName)
                : null;

              if (
                currentSubscription?.paystackCustomerCode === parsedEvent.customerCode &&
                expectedPlanCode === parsedEvent.planCode
              ) {
                await db
                  .update(subscriptions)
                  .set({ paystackSubscriptionCode: parsedEvent.subscriptionCode, updatedAt: new Date() })
                  .where(eq(subscriptions.id, currentSubscription.id));
                break;
              }
            }

            console.info(`Ignoring Paystack subscription.create without matching plan metadata: ${providerEventId}`);
            break;
          }

          const interval = typeof parsedEvent.metadata.interval === "string"
            ? parsedEvent.metadata.interval
            : undefined;
          const rawSubscriptionData = (parsedEvent.raw as {
            data?: { amount?: number; currency?: string };
          })?.data;
          await applyPlanPayment(userId, parsedEvent.metadata.planId, interval, {
            provider: provider.name,
            customerCode: parsedEvent.customerCode,
            subscriptionCode: parsedEvent.subscriptionCode,
            planCode: parsedEvent.planCode,
            authorizationCode: parsedEvent.authorizationCode,
            billingAmount: typeof parsedEvent.metadata.planPrice === "number"
              ? parsedEvent.metadata.planPrice
              : rawSubscriptionData?.amount,
            billingCurrency: typeof parsedEvent.metadata.currency === "string"
              ? parsedEvent.metadata.currency
              : rawSubscriptionData?.currency,
            billingIncludedLogs: typeof parsedEvent.metadata.includedLogs === "number"
              ? parsedEvent.metadata.includedLogs
              : undefined,
          });
          break;
        }

        case "subscription.not_renewed":
        case "invoice.payment_failed": {
          await db
            .update(subscriptions)
            .set({ status: "past_due", updatedAt: new Date() })
            .where(eq(subscriptions.userId, userId));
          await syncUserProjectLimits(userId);
          break;
        }

        case "subscription.disable": {
          const now = new Date();
          const [currentSubscription] = await db
            .select({
              id: subscriptions.id,
              currentPeriodEnd: subscriptions.currentPeriodEnd,
            })
            .from(subscriptions)
            .where(eq(subscriptions.userId, userId))
            .limit(1);

          if (currentSubscription?.currentPeriodEnd && currentSubscription.currentPeriodEnd > now) {
            await db
              .update(subscriptions)
              .set({ cancelAtPeriodEnd: true, updatedAt: now })
              .where(and(
                eq(subscriptions.id, currentSubscription.id),
                inArray(subscriptions.status, ["active", "past_due"]),
                gt(subscriptions.currentPeriodEnd, now),
              ));
          } else {
            await expireSubscription(userId);
            await syncUserProjectLimits(userId);
          }
          break;
        }
      }
    }

    // Mark event as processed
    await db
      .update(billingEvents)
      .set({ processedAt: new Date() })
      .where(eq(billingEvents.id, eventLogId));

    return NextResponse.json({ status: true, message: "Webhook processed successfully" }, { status: 200 });
  } catch (error) {
    console.error("Paystack webhook error:", error);
    return NextResponse.json({ status: false, error: "Internal processing error" }, { status: 200 });
  }
}
