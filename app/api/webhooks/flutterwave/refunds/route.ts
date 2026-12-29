import { NextResponse } from "next/server";
import { getPaymentProvider } from "@/lib/billing/providers";
import {
  getRefundByProviderRefundId,
  getRefundByProviderTransactionId,
  sendRefundNotification,
  updateRefundFromProvider,
} from "@/lib/billing/refunds";
import { sendRefundEmail } from "@/lib/email";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringId(value: unknown): string | undefined {
  return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
}

function getDisburseStatus(meta: unknown): string | undefined {
  let value = meta;
  if (typeof meta === "string") {
    try {
      value = JSON.parse(meta);
    } catch {
      return undefined;
    }
  }
  return isRecord(value) && typeof value.disburse_status === "string"
    ? value.disburse_status
    : undefined;
}

async function notifyRefund(refundId: string) {
  await sendRefundNotification(refundId, "final", async (details, status) => {
    await sendRefundEmail({
      to: details.userEmail,
      userName: details.userName,
      amount: details.amount,
      currency: details.currency,
      paymentType: details.paymentType,
      transactionReference: details.providerReference,
      providerRefundReference: details.providerRefundId,
      status,
      idempotencyKey: `refund-email:${details.id}:${status}`,
    });
  });
}

export async function POST(request: Request) {
  try {
    const rawBody = await request.text();
    const provider = await getPaymentProvider("flutterwave");
    if (!provider.verifyWebhookSignature(rawBody, request.headers.get("verif-hash"))) {
      return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
    }
    if (!isRecord(payload)) {
      return NextResponse.json({ error: "Invalid refund payload" }, { status: 400 });
    }
    const data = isRecord(payload.data) ? payload.data : payload;
    const providerRefundId = stringId(data.id);
    const providerTransactionId = stringId(
      data.TransactionId ?? data.transaction_id ?? data.tx_id,
    );
    const status = typeof data.status === "string" ? data.status : null;
    const amount = Number(data.AmountRefunded ?? data.amount_refunded ?? data.amount);
    if (
      !providerRefundId ||
      !/^\d+$/.test(providerRefundId) ||
      !status ||
      !Number.isFinite(amount) ||
      amount < 0
    ) {
      return NextResponse.json({ error: "Refund payload is missing required fields." }, { status: 400 });
    }

    let refund = await getRefundByProviderRefundId(providerRefundId);
    if (!refund && providerTransactionId) {
      refund = await getRefundByProviderTransactionId(providerTransactionId);
    }
    if (!refund) {
      console.warn(`Flutterwave refund webhook has no matching local refund: ${providerRefundId}`);
      return NextResponse.json({ error: "Refund record not found." }, { status: 503 });
    }

    const result = await updateRefundFromProvider({
      refundId: refund.id,
      providerRefund: {
        id: providerRefundId,
        status,
        amount,
        transactionId: providerTransactionId,
        reference: typeof data.FlwRef === "string"
          ? data.FlwRef
          : typeof data.flw_ref === "string"
            ? data.flw_ref
            : undefined,
      },
      disburseStatus: getDisburseStatus(data.meta),
    });
    if (result.refund.status === "completed" || result.refund.status === "failed") {
      try {
        await notifyRefund(refund.id);
      } catch (error) {
        console.error(`Failed to send final refund email for ${refund.id}:`, error);
      }
    }

    return NextResponse.json({ status: true, message: "Refund status updated." });
  } catch (error) {
    console.error("Flutterwave refund webhook error:", error);
    return NextResponse.json({ error: "Refund webhook processing failed." }, { status: 500 });
  }
}
