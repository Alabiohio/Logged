import { auth } from "@/lib/auth";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import {
  cancelSubscription as disableSubscriptionAutoRenew,
  enableSubscriptionAutoRenew,
  getUserSubscription,
} from "@/lib/billing/subscription";
import { getPaymentProvider } from "@/lib/billing/providers";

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

    if (!body.enabled) {
      if (subscription.paystackSubscriptionCode) {
        const provider = await getPaymentProvider();
        const disabled = await provider.setSubscriptionAutoRenew(
          subscription.paystackSubscriptionCode,
          false
        );
        if (!disabled) {
          return NextResponse.json(
            { error: `${provider.name} could not turn off auto-renew. Please try again.` },
            { status: 502 }
          );
        }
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

    if (!subscription.paystackSubscriptionCode) {
      return NextResponse.json(
        { error: "This subscription cannot be re-enabled online. Please contact support." },
        { status: 409 }
      );
    }

    const provider = await getPaymentProvider();
    const enabled = await provider.setSubscriptionAutoRenew(subscription.paystackSubscriptionCode, true);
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
    console.error("Error updating subscription auto-renew:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
