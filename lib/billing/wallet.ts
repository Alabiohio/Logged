import { db } from "@/lib/db";
import { walletAccounts, walletTransactions } from "@/db/schema";
import { and, eq, gte, sql } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { getUserBillingCurrency } from "./config";
import { toWalletAmountUnits } from "./wallet-amounts";

export async function getOrCreateWallet(userId: string, currency?: string) {
  const walletCurrency = (currency ?? await getUserBillingCurrency(userId)).toUpperCase();
  const existing = await db
    .select()
    .from(walletAccounts)
    .where(and(eq(walletAccounts.userId, userId), eq(walletAccounts.currency, walletCurrency)))
    .limit(1);

  if (existing[0]) return existing[0];

  const wallet = {
    id: uuidv4(),
    userId,
    balance: 0,
    currency: walletCurrency,
    status: "active",
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  try {
    const inserted = await db.insert(walletAccounts).values(wallet).returning();
    return inserted[0] ?? wallet;
  } catch {
    const recheck = await db
      .select()
      .from(walletAccounts)
      .where(and(eq(walletAccounts.userId, userId), eq(walletAccounts.currency, walletCurrency)))
      .limit(1);
    if (recheck[0]) return recheck[0];
    throw new Error("Unable to create wallet");
  }
}

export async function creditWalletDeposit(params: {
  userId: string;
  amount: number;
  currency?: string;
  provider: string;
  providerReference: string;
  idempotencyKey: string;
}) {
  if (!Number.isFinite(params.amount) || params.amount <= 0) {
    throw new Error("Deposit amount must be a positive currency amount");
  }

  const wallet = await getOrCreateWallet(params.userId, params.currency);
  const amountUnits = toWalletAmountUnits(params.amount, wallet.currency);
  if (amountUnits <= 0) {
    throw new Error("Deposit amount must be at least one wallet accounting unit.");
  }
  return db.transaction(async (tx) => {
    const existing = await tx
      .select()
      .from(walletTransactions)
      .where(eq(walletTransactions.idempotencyKey, params.idempotencyKey))
      .limit(1);
    if (existing[0]) return existing[0];

    const updated = await tx
      .update(walletAccounts)
      .set({ balance: sql`${walletAccounts.balance} + ${amountUnits}`, updatedAt: new Date() })
      .where(eq(walletAccounts.id, wallet.id))
      .returning();
    if (!updated[0]) throw new Error("Unable to credit wallet");

    const transaction = {
      id: uuidv4(),
      walletId: wallet.id,
      userId: params.userId,
      type: "deposit",
      amount: amountUnits,
      balanceBefore: updated[0].balance - amountUnits,
      balanceAfter: updated[0].balance,
      currency: wallet.currency,
      status: "completed",
      provider: params.provider,
      providerReference: params.providerReference,
      idempotencyKey: params.idempotencyKey,
      metadata: null,
      createdAt: new Date(),
    };
    const inserted = await tx.insert(walletTransactions).values(transaction).returning();
    return inserted[0] ?? transaction;
  });
}

export async function debitWalletForPaygUnit(params: {
  userId: string;
  idempotencyKey: string;
  amount: number;
  currency?: string;
}) {
  if (!Number.isFinite(params.amount) || params.amount <= 0) {
    throw new Error("PAYG debit amount must be a positive currency amount.");
  }
  const wallet = await getOrCreateWallet(params.userId, params.currency);
  const amount = toWalletAmountUnits(params.amount, wallet.currency);
  if (amount <= 0) {
    throw new Error("PAYG debit must be at least one wallet accounting unit.");
  }
  return db.transaction(async (tx) => {
    const existing = await tx
      .select()
      .from(walletTransactions)
      .where(eq(walletTransactions.idempotencyKey, params.idempotencyKey))
      .limit(1);
    if (existing[0]) return existing[0];

    const updated = await tx
      .update(walletAccounts)
      .set({ balance: sql`${walletAccounts.balance} - ${amount}`, updatedAt: new Date() })
      .where(and(eq(walletAccounts.id, wallet.id), gte(walletAccounts.balance, amount)))
      .returning();
    if (!updated[0]) throw new Error("PAYG wallet balance is insufficient");

    const transaction = {
      id: uuidv4(),
      walletId: wallet.id,
      userId: params.userId,
      type: "payg_debit",
      amount: -amount,
      balanceBefore: updated[0].balance + amount,
      balanceAfter: updated[0].balance,
      currency: wallet.currency,
      status: "completed",
      provider: null,
      providerReference: null,
      idempotencyKey: params.idempotencyKey,
      metadata: null,
      createdAt: new Date(),
    };
    const inserted = await tx.insert(walletTransactions).values(transaction).returning();
    return inserted[0] ?? transaction;
  });
}