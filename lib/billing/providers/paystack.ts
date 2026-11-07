import crypto from "crypto";
import {
  PaymentProvider,
  CustomerParams,
  CheckoutParams,
  ChargeAuthorizationParams,
  ParsedWebhookEvent,
} from "./types";
import { createCustomer as paystackCreateCustomer } from "@/lib/paystack/customers";
import {
  initializeTransaction as paystackInitializeTransaction,
  chargeAuthorization as paystackChargeAuthorization,
} from "@/lib/paystack/transactions";
import {
  cancelSubscription as paystackCancelSubscription,
  enableSubscription as paystackEnableSubscription,
  getSubscription as paystackGetSubscription,
} from "@/lib/paystack/subscriptions";
import { PaystackError } from "@/lib/paystack/client";

export class PaystackPaymentProvider implements PaymentProvider {
  public readonly name = "paystack";

  async createCustomer(params: CustomerParams): Promise<{ customerCode: string }> {
    const res = await paystackCreateCustomer(params);
    return { customerCode: res.customerCode };
  }

  async initializeCheckout(params: CheckoutParams): Promise<{
    authorizationUrl: string;
    reference: string;
  }> {
    const res = await paystackInitializeTransaction({
      email: params.email,
      amount: params.amount,
      currency: params.currency,
      planCode: params.planCode,
      callbackUrl: params.callbackUrl,
      metadata: params.metadata,
    });
    return {
      authorizationUrl: res.authorizationUrl,
      reference: res.reference,
    };
  }

  async chargeAuthorization(params: ChargeAuthorizationParams): Promise<{
    reference: string;
  }> {
    const res = await paystackChargeAuthorization({
      authorizationCode: params.authorizationCode,
      email: params.email,
      amount: params.amount,
      currency: params.currency,
      metadata: params.metadata,
    });
    return { reference: res.reference };
  }

  async setSubscriptionAutoRenew(subscriptionCode: string, enabled: boolean): Promise<boolean> {
    const subscription = await paystackGetSubscription(subscriptionCode);
    const status = subscription.status.toLowerCase().replace(/_/g, "-");

    if (
      (enabled && status === "active") ||
      (!enabled && ["non-renewing", "cancelled", "canceled"].includes(status))
    ) {
      return true;
    }

    if (enabled && ["cancelled", "canceled"].includes(status)) {
      throw new PaystackError("Subscription has been cancelled, and cannot be reactivated");
    }

    if (!subscription.email_token) {
      throw new Error("Paystack did not return an email token for this subscription.");
    }

    return enabled
      ? paystackEnableSubscription(subscriptionCode, subscription.email_token)
      : paystackCancelSubscription(subscriptionCode, subscription.email_token);
  }

  verifyWebhookSignature(rawBody: string, signature: string | null): boolean {
    const secret = process.env.PAYSTACK_SECRET_KEY || process.env.PAYSTACK_WEBHOOK_SECRET;
    if (!secret || !signature) {
      return false;
    }
    const hash = crypto.createHmac("sha512", secret).update(rawBody).digest("hex");
    return hash === signature;
  }

  parseWebhookEvent(rawBody: string): ParsedWebhookEvent {
    const payload = JSON.parse(rawBody);
    const eventType = (payload.event as string) || "unknown";
    const data = payload.data || {};

    const providerEventId =
      data.id?.toString() ||
      data.reference ||
      `${eventType}_${data.customer?.customer_code || ""}_${data.createdAt || Date.now()}`;

    return {
      eventType,
      providerEventId,
      userId: data.metadata?.userId,
      customerCode: data.customer?.customer_code,
      subscriptionCode: data.subscription_code,
      planCode: data.plan?.plan_code || data.plan_object?.plan_code,
      metadata: data.metadata,
      raw: payload,
    };
  }
}
