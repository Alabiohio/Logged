import { auth } from "@/lib/auth";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { getPaymentProvider } from "@/lib/billing/providers";
import { getOrCreateWallet } from "@/lib/billing/wallet";
import { billingProfileUrl, getBillingProfile, isBillingProfileComplete } from "@/lib/billing/profile";
import {
  getBillingConfig,
  getMinimumWalletDeposit,
  getUserBillingCurrency,
  toCurrencyMinorUnits,
} from "@/lib/billing/config";
import { fromWalletAmountUnits, toWalletAmountUnits } from "@/lib/billing/wallet-amounts";

export async function GET() {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  try {
    const [config, currency] = await Promise.all([
      getBillingConfig(),
      getUserBillingCurrency(session.user.id),
    ]);
    const wallet = await getOrCreateWallet(session.user.id, currency);
    return NextResponse.json({
      id: wallet.id,
      balance: fromWalletAmountUnits(wallet.balance, wallet.currency),
      currency: wallet.currency,
      status: wallet.status,
      minimumDeposit: getMinimumWalletDeposit(config, wallet.currency),
    });
  } catch (error) {
    console.error("Error fetching billing wallet:", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Unable to load billing wallet." },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  try {
    const body = await request.json();
    const amount = body.amount;
    const [config, currency] = await Promise.all([
      getBillingConfig(),
      getUserBillingCurrency(session.user.id),
    ]);
    const wallet = await getOrCreateWallet(session.user.id, currency);
    const minimumDeposit = getMinimumWalletDeposit(config, wallet.currency);
    let amountUnits: number;
    try {
      if (typeof amount !== "number") throw new Error("Deposit amount must be a number.");
      amountUnits = toWalletAmountUnits(amount, wallet.currency);
    } catch {
      return NextResponse.json(
        { error: "Deposit amount has unsupported currency precision." },
        { status: 400 }
      );
    }
    if (amount < minimumDeposit || amountUnits <= 0) {
      return NextResponse.json(
        {
          error: `Deposit amount must be at least ${wallet.currency} ${minimumDeposit.toLocaleString()}.`,
        },
        { status: 400 }
      );
    }

    const billingProfile = await getBillingProfile(session.user.id);
    if (!isBillingProfileComplete(billingProfile)) {
      return NextResponse.json(
        {
          error: "Complete your billing information before starting a deposit.",
          billingDetailsUrl: billingProfileUrl(
            `/dashboard/settings/billing?resume=deposit&amount=${amount}`
          ),
        },
        { status: 428 }
      );
    }

    const provider = await getPaymentProvider();
    const baseUrl = process.env.APP_URL || "http://localhost:3000";
    const transaction = await provider.initializeCheckout({
      email: billingProfile.email!,
      amount: toCurrencyMinorUnits(amount, wallet.currency),
      currency: wallet.currency,
      callbackUrl: `${baseUrl}/dashboard/settings/billing?wallet=success&provider=${provider.name}`,
      metadata: {
        type: "wallet_deposit",
        userId: session.user.id,
        walletId: wallet.id,
        amount,
        currency: wallet.currency,
      },
    });

    return NextResponse.json({ authorizationUrl: transaction.authorizationUrl, reference: transaction.reference });
  } catch (error) {
    console.error("Error creating wallet deposit:", error);
    return NextResponse.json({ error: "Unable to start wallet deposit." }, { status: 500 });
  }
}