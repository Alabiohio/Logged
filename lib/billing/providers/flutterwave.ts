import crypto from "crypto";
import {
  FlutterwaveError,
  flutterwaveGet,
  flutterwaveGetRaw,
  flutterwavePost,
  flutterwavePut,
  getFlutterwaveSecretHash,
} from "@/lib/flutterwave/client";
import { toCurrencyMinorUnits } from "@/lib/billing/config";
import {
  CheckoutParams,
  ChargeAuthorizationParams,
  ParsedWebhookEvent,
  PaymentProvider,
  VerifiedTransaction,
} from "./types";

type FlutterwaveTransaction = {
  id: number;
  status: string;
  tx_ref: string;
  amount: number;
  currency: string;
  meta?: Record<string, unknown>;
  customer?: { id?: number; email?: string };
  subscription_id?: number;
  payment_plan?: number;
  card?: { token?: string };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringId(value: unknown): string | undefined {
  return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
}

function getCountryCode(value: string | undefined): string {
  const country = value?.trim() ?? "";
  if (/^[A-Za-z]{2}$/.test(country)) return country.toUpperCase();
  if (!country) {
    throw new FlutterwaveError("A billing country is required for tokenized charges.");
  }

  const displayNames = new Intl.DisplayNames(["en"], { type: "region" });
  for (let first = 65; first <= 90; first++) {
    for (let second = 65; second <= 90; second++) {
      const code = String.fromCharCode(first, second);
      const displayName = displayNames.of(code);
      if (displayName && displayName !== code && displayName.toLowerCase() === country.toLowerCase()) {
        return code;
      }
    }
  }
  throw new FlutterwaveError("Use a two-letter ISO country code in the billing profile for tokenized charges.");
}

function isFlutterwaveTransaction(value: unknown): value is FlutterwaveTransaction {
  return isRecord(value) &&
    typeof value.id === "number" &&
    typeof value.status === "string" &&
    typeof value.tx_ref === "string" &&
    typeof value.amount === "number" &&
    typeof value.currency === "string";
}

function transactionData(value: unknown): FlutterwaveTransaction {
  if (!isFlutterwaveTransaction(value)) {
    throw new FlutterwaveError("Flutterwave returned an incomplete transaction.");
  }
  return value;
}

export class FlutterwavePaymentProvider implements PaymentProvider {
  public readonly name = "flutterwave";

  async initializeCheckout(params: CheckoutParams): Promise<{
    authorizationUrl: string;
    reference: string;
  }> {
    const txRef = crypto.randomUUID();
    const currency = params.currency ?? "USD";
    const fractionDigits = new Intl.NumberFormat("en", {
      style: "currency",
      currency,
    }).resolvedOptions().maximumFractionDigits ?? 2;
    const amount = params.amount / 10 ** fractionDigits;
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new FlutterwaveError("Checkout amount must be a positive currency amount.");
    }

    const body: Record<string, unknown> = {
      tx_ref: txRef,
      amount,
      currency,
      redirect_url: params.callbackUrl,
      customer: {
        email: params.email,
        name: params.name,
        phonenumber: params.phone,
      },
      meta: params.metadata,
    };

    if (params.planCode) {
      const paymentPlanId = Number(params.planCode);
      if (!Number.isSafeInteger(paymentPlanId) || paymentPlanId <= 0) {
        throw new FlutterwaveError("The configured Flutterwave payment plan ID must be a positive integer.");
      }
      body.payment_plan = paymentPlanId;
    }

    const response = await flutterwavePost<{ link?: string }>("/payments", body);
    if (!response.data.link) {
      throw new FlutterwaveError("Flutterwave did not return a checkout URL.");
    }
    return { authorizationUrl: response.data.link, reference: txRef };
  }

  async chargeAuthorization(params: ChargeAuthorizationParams): Promise<{ reference: string }> {
    const currency = params.currency ?? "USD";
    const fractionDigits = new Intl.NumberFormat("en", {
      style: "currency",
      currency,
    }).resolvedOptions().maximumFractionDigits ?? 2;
    const reference = crypto.randomUUID();
    const response = await flutterwavePost<{ id?: number }>("/tokenized-charges", {
      token: params.authorizationCode,
      email: params.email,
      country: getCountryCode(params.country),
      amount: params.amount / 10 ** fractionDigits,
      currency,
      tx_ref: reference,
      meta: params.metadata,
    });
    if (!response.data.id) {
      throw new FlutterwaveError("Flutterwave did not return a tokenized charge ID.");
    }
    return { reference };
  }

  async setSubscriptionAutoRenew(subscriptionCode: string, enabled: boolean): Promise<boolean> {
    if (enabled) {
      throw new FlutterwaveError("Flutterwave subscriptions that were cancelled cannot be reactivated.");
    }
    const response = await flutterwavePut<{ status?: string }>(
      `/subscriptions/${encodeURIComponent(subscriptionCode)}/cancel`,
    );
    return response.status === "success";
  }

  async verifyTransaction(transactionId: string): Promise<VerifiedTransaction> {
    const response = await flutterwaveGet<unknown>(
      `/transactions/${encodeURIComponent(transactionId)}/verify`,
    );
    const data = transactionData(response.data);
    return {
      status: data.status === "successful" ? "success" : data.status,
      reference: data.tx_ref,
      amount: toCurrencyMinorUnits(data.amount, data.currency),
      currency: data.currency,
      metadata: data.meta,
      customerCode: data.customer?.id?.toString(),
      subscriptionCode: data.subscription_id?.toString(),
      planCode: data.payment_plan?.toString(),
      authorizationCode: data.card?.token,
    };
  }

  async refundTransaction(params: {
    transactionId: string;
    amount?: number;
    comments: string;
    callbackUrl: string;
  }) {
    if (!/^\d+$/.test(params.transactionId)) {
      throw new FlutterwaveError("The Flutterwave transaction ID must be numeric.");
    }
    if (params.amount !== undefined && (!Number.isSafeInteger(params.amount) || params.amount <= 0)) {
      throw new FlutterwaveError("Refund amount must be a positive minor-unit integer.");
    }

    const response = await flutterwavePost<unknown>(
      `/transactions/${encodeURIComponent(params.transactionId)}/refund`,
      {
        ...(params.amount === undefined ? {} : { amount: params.amount }),
        comments: params.comments,
        callbackurl: params.callbackUrl,
      },
    );
    if (!isRecord(response.data)) {
      throw new FlutterwaveError("Flutterwave returned an incomplete refund response.");
    }

    const id = stringId(response.data.id);
    const status = typeof response.data.status === "string" ? response.data.status : undefined;
    const amount = typeof response.data.amount_refunded === "number"
      ? response.data.amount_refunded
      : params.amount;
    const transactionId = stringId(response.data.tx_id);
    const reference = typeof response.data.flw_ref === "string" ? response.data.flw_ref : undefined;
    if (!id || !status || amount === undefined || !Number.isFinite(amount)) {
      throw new FlutterwaveError("Flutterwave returned an incomplete refund response.");
    }

    return { id, status, amount, transactionId, reference };
  }

  async getRefund(refundId: string) {
    if (!/^\d+$/.test(refundId)) {
      throw new FlutterwaveError("The Flutterwave refund ID must be numeric.");
    }
    const response = await flutterwaveGetRaw<unknown>(`/refunds/${encodeURIComponent(refundId)}`);
    if (!isRecord(response)) {
      throw new FlutterwaveError("Flutterwave returned an incomplete refund status.");
    }

    const id = stringId(response.id);
    const status = typeof response.status === "string" ? response.status : undefined;
    const amount = typeof response.amount_refunded === "number" ? response.amount_refunded : undefined;
    const transactionId = stringId(response.transaction_id);
    const reference = typeof response.flw_ref === "string" ? response.flw_ref : undefined;
    if (!id || !status || amount === undefined || !Number.isFinite(amount)) {
      throw new FlutterwaveError("Flutterwave returned an incomplete refund status.");
    }
    return { id, status, amount, transactionId, reference };
  }

  verifyWebhookSignature(_rawBody: string, signature: string | null): boolean {
    const secretHash = getFlutterwaveSecretHash();
    if (!secretHash || !signature) return false;
    const expected = Buffer.from(secretHash);
    const received = Buffer.from(signature);
    return expected.length === received.length && crypto.timingSafeEqual(expected, received);
  }

  parseWebhookEvent(rawBody: string): ParsedWebhookEvent {
    const payload: unknown = JSON.parse(rawBody);
    if (!isRecord(payload) || !isRecord(payload.data)) {
      throw new FlutterwaveError("Flutterwave webhook payload is malformed.");
    }
    const data = payload.data;
    const customer = isRecord(data.customer) ? data.customer : undefined;
    const card = isRecord(data.card) ? data.card : undefined;
    const subscription = isRecord(data.subscription) ? data.subscription : undefined;
    const plan = isRecord(data.plan) ? data.plan : undefined;
    const metadata = isRecord(data.meta) ? data.meta : undefined;
    const eventType = typeof payload.event === "string" ? payload.event : "unknown";
    const eventIdentifier = stringId(data.id) || stringId(data.tx_ref) || stringId(subscription?.id);
    if (!eventIdentifier) {
      throw new FlutterwaveError("Flutterwave webhook is missing a transaction identifier.");
    }

    return {
      eventType,
      providerEventId: `flutterwave:${eventType}:${eventIdentifier}`,
      userId: typeof metadata?.userId === "string" ? metadata.userId : undefined,
      customerCode: stringId(customer?.id),
      subscriptionCode: stringId(data.subscription_id)
        || stringId(subscription?.id)
        || (eventType.startsWith("subscription.") ? stringId(data.id) : undefined),
      planCode: stringId(data.payment_plan) || stringId(data.plan_id) || stringId(plan?.id),
      authorizationCode: typeof card?.token === "string" ? card.token : undefined,
      metadata,
      raw: payload,
    };
  }
}
