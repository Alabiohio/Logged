import { auth } from "@/lib/auth";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import {
  cancelSubscription as disableSubscriptionAutoRenew,
  enableSubscriptionAutoRenew,
  getUserSubscription,
} from "@/lib/billing/subscription";
import { getPaymentProvider } from "@/lib/billing/providers";
import { getPaystackPlanCode } from "@/lib/billing/paystack-plan-code";
import { findPaystackSubscription } from "@/lib/paystack/subscriptions";
import { db } from "@/lib/db";
import { subscriptions } from "@/db/schema";
import { and, eq, isNull } from "drizzle-orm";
import { PaystackError } from "@/lib/paystack/client";
import { FlutterwaveError } from "@/lib/flutterwave/client";

export async function PATCH(request: Request) {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  if (
    typeof body !== "object" ||
    body === null ||
    !("enabled" in body) ||
    typeof body.enabled !== "boolean"
  ) {
    return NextResponse.json({ error: "An enabled boolean is required." }, { status: 400 });
  }

  try {
    const userId = session.user.id;
    const subWithPlan = await getUserSubscription(userId);

    if (
      !subWithPlan ||
      subWithPlan.plan.price <= 0 ||
      !["active", "past_due"].includes(subWithPlan.subscription.status)
    ) {
      return NextResponse.json(
        { error: "No active paid subscription can be renewed." },
        { status: 400 }
      );
    }

    const subscription = subWithPlan.subscription;
    const providerName = subscription.paymentProvider || "paystack";
    let subscriptionCode = providerName === "flutterwave"
      ? subscription.flutterwaveSubscriptionId
      : subscription.paystackSubscriptionCode;

    if (!subscriptionCode && providerName === "paystack") {
      const customerCode = subscription.paystackCustomerCode;
      const planCode = getPaystackPlanCode(subWithPlan.plan.name);
      if (!customerCode || !planCode) {
        return NextResponse.json(
          { error: "Paystack subscription details are missing. Please contact support." },
          { status: 409 }
        );
      }

      const providerSubscription = await findPaystackSubscription(
        customerCode,
        planCode,
        subscription.currentPeriodEnd,
      );
      if (!providerSubscription) {
        return NextResponse.json(
          { error: "Could not uniquely identify your Paystack subscription. Please contact support." },
          { status: 409 }
        );
      }

      subscriptionCode = providerSubscription.subscription_code;
      await db
        .update(subscriptions)
        .set({ paystackSubscriptionCode: subscriptionCode, updatedAt: new Date() })
        .where(and(
          eq(subscriptions.id, subscription.id),
          isNull(subscriptions.paystackSubscriptionCode),
        ));
    }

    if (!subscriptionCode) {
      return NextResponse.json(
        { error: `${providerName} subscription details are missing. Please contact support.` },
        { status: 409 }
      );
    }

    const provider = await getPaymentProvider(providerName);
    if (!body.enabled) {
      const disabled = await provider.setSubscriptionAutoRenew(subscriptionCode, false);
      if (!disabled) {
        return NextResponse.json(
          { error: `${provider.name} could not turn off auto-renew. Please try again.` },
          { status: 502 }
        );
      }

      const updated = await disableSubscriptionAutoRenew(userId);
      return NextResponse.json({
        success: true,
        cancelAtPeriodEnd: updated?.cancelAtPeriodEnd ?? true,
        currentPeriodEnd: updated?.currentPeriodEnd ?? null,
      });
    }

    if (!subscription.cancelAtPeriodEnd) {
      return NextResponse.json({ success: true, cancelAtPeriodEnd: false });
    }

    if (!subscription.currentPeriodEnd || subscription.currentPeriodEnd <= new Date()) {
      return NextResponse.json(
        { error: "This subscription period has ended. Choose a plan to start a new subscription." },
        { status: 409 }
      );
    }

    const enabled = await provider.setSubscriptionAutoRenew(subscriptionCode, true);
    if (!enabled) {
      return NextResponse.json(
        { error: `${provider.name} could not enable subscription renewal. Please try again.` },
        { status: 502 }
      );
    }

    const updated = await enableSubscriptionAutoRenew(userId);
    if (!updated) {
      throw new Error("Subscription was renewed with the provider but could not be updated locally.");
    }

    return NextResponse.json({
      success: true,
      cancelAtPeriodEnd: updated.cancelAtPeriodEnd,
      currentPeriodEnd: updated.currentPeriodEnd,
    });
  } catch (error) {
    if (
      error instanceof PaystackError &&
      error.rawMessage.toLowerCase().includes("subscription has been cancelled")
    ) {
      return NextResponse.json(
        {
          error: "This subscription has already been cancelled. You can subscribe again after your current billing period ends.",
        },
        { status: 409 }
      );
    }
    if (error instanceof FlutterwaveError && error.message.toLowerCase().includes("cannot be reactivated")) {
      return NextResponse.json(
        { error: "This Flutterwave subscription has been cancelled and cannot be reactivated. Subscribe again after the current billing period ends." },
        { status: 409 }
      );
    }

    console.error("Error updating subscription auto-renew:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
