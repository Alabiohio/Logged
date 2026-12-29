import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { FlutterwavePaymentProvider } from "./flutterwave";
import { FlutterwaveError } from "@/lib/flutterwave/client";

const originalFetch = globalThis.fetch;
const originalSecret = process.env.FLW_SECRET_KEY;
const originalFullSecret = process.env.FLUTTERWAVE_SECRET_KEY;
const originalWebhookHash = process.env.FLW_WEBHOOK_SECRET_HASH;
const originalFullWebhookHash = process.env.FLUTTERWAVE_SECRET_HASH;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalSecret === undefined) delete process.env.FLW_SECRET_KEY;
  else process.env.FLW_SECRET_KEY = originalSecret;
  if (originalFullSecret === undefined) delete process.env.FLUTTERWAVE_SECRET_KEY;
  else process.env.FLUTTERWAVE_SECRET_KEY = originalFullSecret;
  if (originalWebhookHash === undefined) delete process.env.FLW_WEBHOOK_SECRET_HASH;
  else process.env.FLW_WEBHOOK_SECRET_HASH = originalWebhookHash;
  if (originalFullWebhookHash === undefined) delete process.env.FLUTTERWAVE_SECRET_HASH;
  else process.env.FLUTTERWAVE_SECRET_HASH = originalFullWebhookHash;
});

test("Flutterwave checkout sends major-unit amount and payment plan ID", async () => {
  delete process.env.FLUTTERWAVE_SECRET_KEY;
  process.env.FLW_SECRET_KEY = "test-secret";
  let requestBody: Record<string, unknown> | undefined;
  globalThis.fetch = async (_input, init) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return Response.json({ status: "success", data: { link: "https://checkout.test/pay" } });
  };

  const checkout = await new FlutterwavePaymentProvider().initializeCheckout({
    email: "billing@example.com",
    amount: 500_000,
    currency: "NGN",
    planCode: "12345",
    callbackUrl: "https://app.test/billing",
  });

  assert.equal(requestBody?.amount, 5000);
  assert.equal(requestBody?.payment_plan, 12345);
  assert.equal(checkout.authorizationUrl, "https://checkout.test/pay");
  assert.ok(checkout.reference);
});

test("Flutterwave checkout accepts the full-prefix secret key", async () => {
  delete process.env.FLW_SECRET_KEY;
  process.env.FLUTTERWAVE_SECRET_KEY = "full-prefix-secret";
  let authorization: string | null = null;
  globalThis.fetch = async (_input, init) => {
    authorization = new Headers(init?.headers).get("Authorization");
    return Response.json({ status: "success", data: { link: "https://checkout.test/pay" } });
  };

  await new FlutterwavePaymentProvider().initializeCheckout({
    email: "billing@example.com",
    amount: 500_000,
    currency: "NGN",
    callbackUrl: "https://app.test/billing",
  });

  assert.equal(authorization, "Bearer full-prefix-secret");
});

test("Flutterwave verification normalizes successful amounts to minor units", async () => {
  delete process.env.FLUTTERWAVE_SECRET_KEY;
  process.env.FLW_SECRET_KEY = "test-secret";
  globalThis.fetch = async () => Response.json({
    status: "success",
    data: {
      id: 123,
      status: "successful",
      tx_ref: "tx-123",
      amount: 5000,
      currency: "NGN",
      meta: { userId: "user-1" },
      card: { token: "card-token" },
    },
  });

  const transaction = await new FlutterwavePaymentProvider().verifyTransaction("123");

  assert.equal(transaction.status, "success");
  assert.equal(transaction.amount, 500_000);
  assert.equal(transaction.reference, "tx-123");
  assert.equal(transaction.authorizationCode, "card-token");
});

test("Flutterwave verification tolerates floating-point noise in USD amounts", async () => {
  delete process.env.FLUTTERWAVE_SECRET_KEY;
  process.env.FLW_SECRET_KEY = "test-secret";
  globalThis.fetch = async () => Response.json({
    status: "success",
    data: {
      id: 124,
      status: "successful",
      tx_ref: "tx-usd",
      amount: 4.849999999999999,
      currency: "USD",
    },
  });

  const transaction = await new FlutterwavePaymentProvider().verifyTransaction("124");

  assert.equal(transaction.amount, 485);
  assert.equal(transaction.currency, "USD");
});

test("Flutterwave verification rejects actual sub-cent amounts", async () => {
  delete process.env.FLUTTERWAVE_SECRET_KEY;
  process.env.FLW_SECRET_KEY = "test-secret";
  globalThis.fetch = async () => Response.json({
    status: "success",
    data: {
      id: 125,
      status: "successful",
      tx_ref: "tx-invalid-usd",
      amount: 4.851,
      currency: "USD",
    },
  });

  await assert.rejects(() => new FlutterwavePaymentProvider().verifyTransaction("125"));
});

test("Flutterwave refund sends the original transaction ID, amount, and callback URL", async () => {
  delete process.env.FLUTTERWAVE_SECRET_KEY;
  process.env.FLW_SECRET_KEY = "test-secret";
  let requestUrl = "";
  let requestBody: Record<string, unknown> | undefined;
  globalThis.fetch = async (input, init) => {
    requestUrl = String(input);
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return Response.json({
      status: "success",
      data: {
        id: 987,
        tx_id: 123,
        flw_ref: "refund-reference",
        amount_refunded: 250,
        status: "completed",
      },
    });
  };

  const refund = await new FlutterwavePaymentProvider().refundTransaction({
    transactionId: "123",
    amount: 250,
    comments: "Approved support refund",
    callbackUrl: "https://app.test/api/webhooks/flutterwave/refunds",
  });

  assert.equal(requestUrl, "https://api.flutterwave.com/v3/transactions/123/refund");
  assert.deepEqual(requestBody, {
    amount: 250,
    comments: "Approved support refund",
    callbackurl: "https://app.test/api/webhooks/flutterwave/refunds",
  });
  assert.equal(refund.id, "987");
  assert.equal(refund.status, "completed");
  assert.equal(refund.transactionId, "123");
});

test("Flutterwave refund distinguishes definite rejections from ambiguous server errors", async () => {
  delete process.env.FLUTTERWAVE_SECRET_KEY;
  process.env.FLW_SECRET_KEY = "test-secret";
  const provider = new FlutterwavePaymentProvider();

  globalThis.fetch = async () => Response.json(
    { status: "error", message: "Refund rejected" },
    { status: 422 },
  );
  await assert.rejects(
    () => provider.refundTransaction({
      transactionId: "123",
      amount: 250,
      comments: "Approved support refund",
      callbackUrl: "https://app.test/api/webhooks/flutterwave/refunds",
    }),
    (error: unknown) => error instanceof FlutterwaveError && error.requestRejected,
  );

  globalThis.fetch = async () => Response.json(
    { status: "error", message: "Provider unavailable" },
    { status: 503 },
  );
  await assert.rejects(
    () => provider.refundTransaction({
      transactionId: "123",
      amount: 250,
      comments: "Approved support refund",
      callbackUrl: "https://app.test/api/webhooks/flutterwave/refunds",
    }),
    (error: unknown) => error instanceof FlutterwaveError && !error.requestRejected,
  );
});

test("Flutterwave refund status reads the provider's unwrapped response", async () => {
  delete process.env.FLUTTERWAVE_SECRET_KEY;
  process.env.FLW_SECRET_KEY = "test-secret";
  globalThis.fetch = async () => Response.json({
    id: 987,
    transaction_id: 123,
    flw_ref: "refund-reference",
    amount_refunded: 250,
    status: "completed-mpgs",
  });

  const refund = await new FlutterwavePaymentProvider().getRefund("987");

  assert.equal(refund.status, "completed-mpgs");
  assert.equal(refund.transactionId, "123");
  assert.equal(refund.amount, 250);
});

test("Flutterwave tokenized charges send the normalized country and currency amount", async () => {
  delete process.env.FLUTTERWAVE_SECRET_KEY;
  process.env.FLW_SECRET_KEY = "test-secret";
  let requestBody: Record<string, unknown> | undefined;
  globalThis.fetch = async (_input, init) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return Response.json({ status: "success", data: { id: 456 } });
  };

  await new FlutterwavePaymentProvider().chargeAuthorization({
    authorizationCode: "card-token",
    email: "billing@example.com",
    country: "Nigeria",
    amount: 25_000,
    currency: "NGN",
  });

  assert.equal(requestBody?.country, "NG");
  assert.equal(requestBody?.amount, 250);
});

test("Flutterwave webhook signatures match the configured secret hash exactly", () => {
  delete process.env.FLUTTERWAVE_SECRET_HASH;
  process.env.FLW_WEBHOOK_SECRET_HASH = "webhook-secret";
  const provider = new FlutterwavePaymentProvider();

  assert.equal(provider.verifyWebhookSignature("ignored", "webhook-secret"), true);
  assert.equal(provider.verifyWebhookSignature("ignored", "other-secret"), false);
  assert.equal(provider.verifyWebhookSignature("ignored", null), false);
});

test("Flutterwave webhook signatures accept the full-prefix secret hash", () => {
  delete process.env.FLW_WEBHOOK_SECRET_HASH;
  process.env.FLUTTERWAVE_SECRET_HASH = "full-prefix-webhook-secret";
  const provider = new FlutterwavePaymentProvider();

  assert.equal(provider.verifyWebhookSignature("ignored", "full-prefix-webhook-secret"), true);
});
