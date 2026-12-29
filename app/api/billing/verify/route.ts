import { auth } from "@/lib/auth";
import { headers } from "next/headers";
import { type NextRequest, NextResponse } from "next/server";
import { setSubscriptionPlan } from "@/lib/billing/subscription";
import { creditWalletDeposit } from "@/lib/billing/wallet";
import { getBillingPeriodEnd, toCurrencyMinorUnits } from "@/lib/billing/config";
import { syncUserProjectLimits } from "@/lib/billing/entitlements";
import { db } from "@/lib/db";
import { plans } from "@/db/schema";
import { eq } from "drizzle-orm";
import { sendPaygDepositEmail, sendSubscriptionPaymentEmail } from "@/lib/email";
import { getPaymentProvider } from "@/lib/billing/providers";
import { fromWalletAmountUnits } from "@/lib/billing/wallet-amounts";

export async function GET(request: NextRequest) {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session || !session.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const transactionId = searchParams.get("transaction_id")
    || searchParams.get("reference")
    || searchParams.get("trxref");

  if (!transactionId) {
    return NextResponse.json({ error: "Transaction identifier is required" }, { status: 400 });
  }

  try {
    const providerName = searchParams.get("provider")
      || (searchParams.has("transaction_id") ? "flutterwave" : "paystack");
    const provider = await getPaymentProvider(providerName);
    const tx = await provider.verifyTransaction(transactionId);

    if (tx.status === "success") {
      const metadata = tx.metadata;
      if (metadata?.userId !== session.user.id) {
        return NextResponse.json({ error: "Transaction does not belong to this account" }, { status: 403 });
      }

      if (metadata.type === "wallet_deposit") {
        const metadataAmount = Number(metadata.amount);
        if (
          !Number.isFinite(metadataAmount) ||
          metadataAmount <= 0 ||
          toCurrencyMinorUnits(metadataAmount, tx.currency) !== tx.amount
        ) {
          return NextResponse.json({ error: "Invalid wallet deposit amount" }, { status: 400 });
        }
        const amount = metadataAmount;

        const walletTransaction = await creditWalletDeposit({
          userId: session.user.id,
          amount,
          currency: tx.currency,
          provider: provider.name,
          providerReference: tx.reference,
          idempotencyKey: `deposit:${provider.name}:${tx.reference}`,
        });
        try {
          await sendPaygDepositEmail({
            to: session.user.email,
            userName: session.user.name || "there",
            amount,
            currency: walletTransaction.currency,
            balanceAfter: fromWalletAmountUnits(walletTransaction.balanceAfter, walletTransaction.currency),
            idempotencyKey: `payg-deposit-email-${tx.reference}`,
          });
        } catch (error) {
          console.error(`Failed to send PAYG deposit email for ${tx.reference}:`, error);
        }

        return NextResponse.json({
          success: true,
          type: "wallet_deposit",
          message: "Wallet deposit received successfully",
        });
      }

      if (typeof metadata.planId !== "string") {
        return NextResponse.json({ error: "Transaction does not contain a configured plan." }, { status: 400 });
      }

      const [selectedPlan] = await db
        .select()
        .from(plans)
        .where(eq(plans.id, metadata.planId))
        .limit(1);
      if (!selectedPlan || selectedPlan.price <= 0) {
        return NextResponse.json({ error: "The purchased plan is no longer available." }, { status: 409 });
      }

      const expectedPrice = typeof metadata.planPrice === "number"
        ? metadata.planPrice
        : selectedPlan.price;
      const expectedCurrency = typeof metadata.currency === "string"
        ? metadata.currency.toUpperCase()
        : selectedPlan.currency.toUpperCase();
      if (tx.amount !== expectedPrice || tx.currency.toUpperCase() !== expectedCurrency) {
        return NextResponse.json({ error: "The verified payment does not match the selected plan." }, { status: 400 });
      }

      const interval = typeof metadata.interval === "string"
        ? metadata.interval
        : selectedPlan.interval;
      if (!interval) {
        return NextResponse.json({ error: "The purchased plan has no billing interval configured." }, { status: 409 });
      }
      const periodStart = new Date();
      await setSubscriptionPlan(session.user.id, selectedPlan.id, {
        provider: provider.name,
        customerCode: tx.customerCode,
        subscriptionCode: tx.subscriptionCode,
        planCode: tx.planCode,
        authorizationCode: tx.authorizationCode,
        billingAmount: expectedPrice,
        billingCurrency: expectedCurrency,
        billingIncludedLogs: typeof metadata.includedLogs === "number"
          ? metadata.includedLogs
          : selectedPlan.includedLogs,
        periodStart,
        periodEnd: getBillingPeriodEnd(periodStart, interval),
      });
      await syncUserProjectLimits(session.user.id, { restoreWithinPlanLimit: true });
      try {
        await sendSubscriptionPaymentEmail({
          to: session.user.email,
          userName: session.user.name || "there",
          planName: selectedPlan.displayName,
          amount: selectedPlan.price,
          currency: selectedPlan.currency,
          interval: selectedPlan.interval ?? undefined,
          transactionReference: tx.reference,
          idempotencyKey: `subscription-payment-email-${tx.reference}`,
        });
      } catch (error) {
        console.error(`Failed to send subscription payment email for ${tx.reference}:`, error);
      }

      return NextResponse.json({
        success: true,
        type: "subscription",
        message: "Subscription upgraded successfully",
        plan: selectedPlan.displayName,
      });
    }

    return NextResponse.json({
      success: false,
      message: `Transaction status: ${tx.status}`,
    }, { status: 400 });
  } catch (error) {
    console.error("Error verifying payment transaction:", error);
    return NextResponse.json({ error: "Failed to verify transaction" }, { status: 500 });
  }
}
