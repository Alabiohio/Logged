import { NextResponse } from "next/server";
import { verifyAdmin } from "@/lib/admin-auth";
import { sendRefundEmail } from "@/lib/email";
import { getFlutterwaveSecretKey, FlutterwaveError } from "@/lib/flutterwave/client";
import { getPaymentProvider } from "@/lib/billing/providers";
import {
  failRefundBeforeProviderAcceptance,
  getRefundById,
  getRefundCandidates,
  markRefundNeedsReview,
  RefundServiceError,
  reserveRefund,
  sendRefundNotification,
  updateRefundFromProvider,
} from "@/lib/billing/refunds";
import { APP_URL } from "@/lib/site-config";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function notifyRefund(refundId: string, stage: "initiated" | "final") {
  await sendRefundNotification(refundId, stage, async (details, status) => {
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

export async function GET() {
  const { authorized } = await verifyAdmin("API GET /api/admin/refunds");
  if (!authorized) {
    return NextResponse.json({ error: "Forbidden: Admin access required" }, { status: 403 });
  }

  try {
    return NextResponse.json({ payments: await getRefundCandidates() });
  } catch (error) {
    console.error("Error fetching refundable Flutterwave payments:", error);
    return NextResponse.json({ error: "Unable to load refundable payments." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const { authorized, user } = await verifyAdmin("API POST /api/admin/refunds");
  if (!authorized || !user) {
    return NextResponse.json({ error: "Forbidden: Admin access required" }, { status: 403 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  if (!isRecord(body)) {
    return NextResponse.json({ error: "Request body must be an object." }, { status: 400 });
  }

  try {
    const provider = await getPaymentProvider("flutterwave");
    if (!provider.refundTransaction || !provider.getRefund) {
      return NextResponse.json({ error: "Flutterwave refunds are not available." }, { status: 501 });
    }

    if (body.action === "refresh") {
      if (typeof body.refundId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.refundId)) {
        return NextResponse.json({ error: "A valid refund ID is required." }, { status: 400 });
      }
      const refund = await getRefundById(body.refundId);
      if (!refund) return NextResponse.json({ error: "Refund record was not found." }, { status: 404 });
      if (refund.status === "completed" || refund.status === "failed") {
        return NextResponse.json({ success: true, status: refund.status });
      }
      if (!refund.providerRefundId) {
        return NextResponse.json({ error: "This refund has no provider reference and needs manual review." }, { status: 409 });
      }

      const providerRefund = await provider.getRefund(refund.providerRefundId);
      const update = await updateRefundFromProvider({
        refundId: refund.id,
        providerRefund,
      });
      if (update.refund.status === "completed" || update.refund.status === "failed") {
        try {
          await notifyRefund(refund.id, "final");
        } catch (error) {
          console.error(`Failed to send final refund email for ${refund.id}:`, error);
        }
      } else {
        try {
          await notifyRefund(refund.id, "initiated");
        } catch (error) {
          console.error(`Failed to send refund email for ${refund.id}:`, error);
        }
      }
      return NextResponse.json({ success: true, status: update.refund.status });
    }

    const providerTransactionId = body.providerTransactionId;
    const amountMinor = body.amountMinor;
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    const idempotencyKey = body.idempotencyKey;
    if (
      typeof providerTransactionId !== "string" ||
      !/^\d+$/.test(providerTransactionId) ||
      typeof amountMinor !== "number" ||
      !Number.isSafeInteger(amountMinor) ||
      amountMinor <= 0 ||
      reason.length < 3 ||
      reason.length > 500 ||
      typeof idempotencyKey !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)
    ) {
      return NextResponse.json(
        { error: "A transaction ID, positive amount, 3-500 character reason, and valid request ID are required." },
        { status: 400 },
      );
    }
    if (!getFlutterwaveSecretKey()) {
      return NextResponse.json({ error: "Flutterwave secret key is not configured." }, { status: 503 });
    }

    const reservation = await reserveRefund({
      providerTransactionId,
      amount: amountMinor,
      reason,
      idempotencyKey,
      initiatedBy: user.id,
    });
    if (!reservation.created) {
      return NextResponse.json({
        success: true,
        status: reservation.refund.status,
        message: "This refund request was already received.",
      });
    }

    let providerRefund;
    try {
      providerRefund = await provider.refundTransaction({
        transactionId: providerTransactionId,
        amount: reservation.fullOriginalAmount ? undefined : amountMinor,
        comments: reason,
        callbackUrl: `${APP_URL.replace(/\/+$/, "")}/api/webhooks/flutterwave/refunds`,
      });
    } catch (error) {
      if (error instanceof FlutterwaveError && error.requestRejected) {
        const failed = await failRefundBeforeProviderAcceptance(reservation.refund.id, error.message);
        if (failed.changed) {
          try {
            await notifyRefund(reservation.refund.id, "final");
          } catch (emailError) {
            console.error(`Failed to send rejected refund email for ${reservation.refund.id}:`, emailError);
          }
        }
        return NextResponse.json(
          { error: "Flutterwave rejected the refund request.", details: error.message, status: "failed" },
          { status: 422 },
        );
      }

      console.error(`Flutterwave refund request needs review for ${reservation.refund.id}:`, error);
      await markRefundNeedsReview(
        reservation.refund.id,
        error instanceof Error ? error.message : "The provider response was inconclusive.",
      );
      return NextResponse.json({
        success: false,
        status: "needs_review",
        message: "The provider response was inconclusive. Check Flutterwave before retrying this refund.",
      }, { status: 202 });
    }

    const update = await updateRefundFromProvider({
      refundId: reservation.refund.id,
      providerRefund,
    });
    try {
      await notifyRefund(
        reservation.refund.id,
        update.refund.status === "completed" || update.refund.status === "failed" ? "final" : "initiated",
      );
    } catch (error) {
      console.error(`Failed to send refund email for ${reservation.refund.id}:`, error);
    }

    return NextResponse.json({
      success: true,
      status: update.refund.status,
      message: update.refund.status === "completed"
        ? "Flutterwave confirmed the refund is complete."
        : update.refund.status === "failed"
          ? "Flutterwave could not complete the refund."
          : "Refund initiated. The customer will be emailed when the provider confirms the outcome.",
    });
  } catch (error) {
    if (error instanceof RefundServiceError) {
      return NextResponse.json({ error: error.message }, { status: error.statusCode });
    }
    console.error("Error initiating Flutterwave refund:", error);
    return NextResponse.json({ error: "Unable to initiate refund." }, { status: 500 });
  }
}
