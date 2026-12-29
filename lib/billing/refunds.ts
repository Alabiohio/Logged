import { and, desc, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { billingEvents, paymentRefunds, users, walletAccounts, walletTransactions } from "@/db/schema";
import { db } from "@/lib/db";
import { fromCurrencyMinorUnits, toCurrencyMinorUnits } from "./config";
import { fromWalletAmountUnits, toWalletAmountUnits } from "./wallet-amounts";
import type { ProviderRefund } from "./providers/types";

const RESERVED_REFUND_STATUSES = new Set(["initiating", "processing", "needs_review", "completed"]);
const FINAL_REFUND_STATUSES = new Set(["completed", "failed"]);
const COMPLETED_PROVIDER_STATUSES = new Set([
  "completed-bank-transfer",
  "completed-momo",
  "completed-mpgs",
  "completed-offline",
  "completed-preauth",
  "completedmpgs",
]);
const FAILED_PROVIDER_STATUSES = new Set(["failed", "declined", "rejected", "cancelled", "canceled"]);

export class RefundServiceError extends Error {
  constructor(message: string, public readonly statusCode: number) {
    super(message);
    this.name = "RefundServiceError";
  }
}

type RefundPaymentType = "subscription" | "wallet_deposit";

type RefundCharge = {
  sourceEventId: string;
  userId: string;
  providerTransactionId: string;
  providerReference: string;
  paymentType: RefundPaymentType;
  amount: number;
  currency: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringId(value: unknown): string | undefined {
  return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
}

function parseRefundCharge(event: typeof billingEvents.$inferSelect): RefundCharge | null {
  if (!event.userId || event.provider !== "flutterwave" || event.eventType !== "charge.completed" || !event.payload) {
    return null;
  }

  try {
    const payload: unknown = JSON.parse(event.payload);
    if (!isRecord(payload) || !isRecord(payload.data)) return null;

    const data = payload.data;
    const metadata = isRecord(data.meta)
      ? data.meta
      : isRecord(data.metadata)
        ? data.metadata
        : {};
    const providerTransactionId = stringId(data.id);
    const providerReference = typeof data.tx_ref === "string" ? data.tx_ref : null;
    if (
      !providerTransactionId ||
      !/^\d+$/.test(providerTransactionId) ||
      !providerReference ||
      data.status !== "successful" ||
      typeof data.amount !== "number" ||
      !Number.isFinite(data.amount) ||
      typeof data.currency !== "string"
    ) return null;

    let paymentType: RefundPaymentType;
    if (metadata.type === "wallet_deposit") {
      paymentType = "wallet_deposit";
    } else if (metadata.settlementType === "payg") {
      return null;
    } else if (
      typeof metadata.planId === "string" ||
      data.payment_plan !== undefined ||
      data.subscription_id !== undefined
    ) {
      paymentType = "subscription";
    } else {
      return null;
    }

    return {
      sourceEventId: event.id,
      userId: event.userId,
      providerTransactionId,
      providerReference,
      paymentType,
      amount: toCurrencyMinorUnits(data.amount, data.currency),
      currency: data.currency.toUpperCase(),
    };
  } catch (error) {
    console.error(`Unable to parse Flutterwave charge event ${event.id}:`, error);
    return null;
  }
}

function reservedAmount(refunds: Array<typeof paymentRefunds.$inferSelect>): number {
  return refunds.reduce(
    (total, refund) => total + (RESERVED_REFUND_STATUSES.has(refund.status) ? refund.amount : 0),
    0,
  );
}

function isRefundInProgress(status: string): boolean {
  return status === "initiating" || status === "processing" || status === "needs_review";
}

function getRefundState(status: string, disburseStatus?: string): "processing" | "completed" | "failed" {
  const normalizedStatus = status.trim().toLowerCase();
  const normalizedDisburseStatus = disburseStatus?.trim().toLowerCase();
  if (FAILED_PROVIDER_STATUSES.has(normalizedStatus) || normalizedDisburseStatus === "failed") {
    return "failed";
  }
  if (COMPLETED_PROVIDER_STATUSES.has(normalizedStatus)) {
    return "completed";
  }
  return "processing";
}

function toCandidate(
  charge: RefundCharge,
  name: string,
  email: string,
  refunds: Array<typeof paymentRefunds.$inferSelect>,
  walletBalanceUnits?: number,
) {
  const allocated = reservedAmount(refunds);
  const completedAmount = refunds.reduce(
    (total, refund) => total + (refund.status === "completed" ? refund.amount : 0),
    0,
  );
  const paymentRemaining = Math.max(0, charge.amount - allocated);
  const walletAvailable = charge.paymentType === "wallet_deposit"
    ? walletBalanceUnits === undefined
      ? 0
      : toCurrencyMinorUnits(fromWalletAmountUnits(walletBalanceUnits, charge.currency), charge.currency)
    : paymentRemaining;
  const maxRefundable = charge.paymentType === "wallet_deposit"
    ? Math.min(paymentRemaining, walletAvailable)
    : paymentRemaining;
  const openRefund = refunds.some((refund) => isRefundInProgress(refund.status));

  return {
    sourceEventId: charge.sourceEventId,
    providerTransactionId: charge.providerTransactionId,
    providerReference: charge.providerReference,
    userId: charge.userId,
    userName: name,
    userEmail: email,
    paymentType: charge.paymentType,
    amount: fromCurrencyMinorUnits(charge.amount, charge.currency),
    amountMinor: charge.amount,
    refundedAmount: fromCurrencyMinorUnits(completedAmount, charge.currency),
    refundedAmountMinor: completedAmount,
    maxRefundable: fromCurrencyMinorUnits(maxRefundable, charge.currency),
    maxRefundableMinor: maxRefundable,
    currency: charge.currency,
    canRefund: maxRefundable > 0 && !openRefund,
    refunds: refunds.map((refund) => ({
      id: refund.id,
      amount: fromCurrencyMinorUnits(refund.amount, refund.currency),
      currency: refund.currency,
      reason: refund.reason,
      status: refund.status,
      providerStatus: refund.providerStatus,
      providerRefundId: refund.providerRefundId,
      createdAt: refund.createdAt.toISOString(),
      initiatedEmailSent: Boolean(refund.initiatedEmailSentAt),
      finalEmailSent: Boolean(refund.finalEmailSentAt),
    })),
  };
}

export async function getRefundCandidates() {
  const events = await db
    .select({
      event: billingEvents,
      userName: users.name,
      userEmail: users.email,
    })
    .from(billingEvents)
    .innerJoin(users, eq(billingEvents.userId, users.id))
    .where(and(
      eq(billingEvents.provider, "flutterwave"),
      eq(billingEvents.eventType, "charge.completed"),
      isNotNull(billingEvents.processedAt),
    ))
    .orderBy(desc(billingEvents.createdAt))
    .limit(250);

  const charges = events
    .map(({ event, userName, userEmail }) => {
      const charge = parseRefundCharge(event);
      return charge ? { charge, userName, userEmail } : null;
    })
    .filter((entry) => entry !== null);
  if (charges.length === 0) return [];

  const sourceEventIds = charges.map(({ charge }) => charge.sourceEventId);
  const providerReferences = charges
    .filter(({ charge }) => charge.paymentType === "wallet_deposit")
    .map(({ charge }) => charge.providerReference);
  const [refundRows, walletRows, walletTransactionsRows] = await Promise.all([
    db.select().from(paymentRefunds).where(inArray(paymentRefunds.sourceEventId, sourceEventIds)),
    providerReferences.length
      ? db.select().from(walletTransactions).where(and(
          eq(walletTransactions.provider, "flutterwave"),
          eq(walletTransactions.type, "deposit"),
          eq(walletTransactions.status, "completed"),
          inArray(walletTransactions.providerReference, providerReferences),
        ))
      : Promise.resolve([]),
    providerReferences.length
      ? db.select().from(walletAccounts).where(inArray(
          walletAccounts.userId,
          [...new Set(charges.filter(({ charge }) => charge.paymentType === "wallet_deposit").map(({ charge }) => charge.userId))],
        ))
      : Promise.resolve([]),
  ]);
  const walletTransactionsByReference = new Map(
    walletRows.map((row) => [row.providerReference, row]),
  );
  const walletBalanceByUserCurrency = new Map(
    walletTransactionsRows.map((row) => [`${row.userId}:${row.currency}`, row.balance]),
  );
  const refundsBySourceEvent = new Map<string, Array<typeof paymentRefunds.$inferSelect>>();
  for (const refund of refundRows) {
    const existing = refundsBySourceEvent.get(refund.sourceEventId) ?? [];
    existing.push(refund);
    refundsBySourceEvent.set(refund.sourceEventId, existing);
  }

  return charges
    .filter(({ charge }) => charge.paymentType !== "wallet_deposit" || walletTransactionsByReference.has(charge.providerReference))
    .map(({ charge, userName, userEmail }) => toCandidate(
      charge,
      userName,
      userEmail,
      refundsBySourceEvent.get(charge.sourceEventId) ?? [],
      walletBalanceByUserCurrency.get(`${charge.userId}:${charge.currency}`),
    ));
}

export async function reserveRefund(params: {
  providerTransactionId: string;
  amount: number;
  reason: string;
  idempotencyKey: string;
  initiatedBy: string;
}) {
  return db.transaction(async (tx) => {
    const [existingRequest] = await tx
      .select()
      .from(paymentRefunds)
      .where(eq(paymentRefunds.idempotencyKey, params.idempotencyKey))
      .limit(1);
    if (existingRequest) {
      if (
        existingRequest.providerTransactionId !== params.providerTransactionId ||
        existingRequest.amount !== params.amount
      ) {
        throw new RefundServiceError("This request key was already used for a different refund.", 409);
      }
      return { refund: existingRequest, created: false, fullOriginalAmount: false };
    }

    const providerEventId = `flutterwave:charge.completed:${params.providerTransactionId}`;
    const [event] = await tx
      .select()
      .from(billingEvents)
      .where(and(
        eq(billingEvents.providerEventId, providerEventId),
        eq(billingEvents.provider, "flutterwave"),
        eq(billingEvents.eventType, "charge.completed"),
        isNotNull(billingEvents.processedAt),
      ))
      .for("update")
      .limit(1);
    if (!event) throw new RefundServiceError("No processed Flutterwave payment matches this transaction.", 404);

    const charge = parseRefundCharge(event);
    if (!charge) throw new RefundServiceError("This Flutterwave payment is not eligible for refunds.", 409);
    const currentRefunds = await tx
      .select()
      .from(paymentRefunds)
      .where(eq(paymentRefunds.sourceEventId, event.id));
    if (currentRefunds.some((refund) => isRefundInProgress(refund.status))) {
      throw new RefundServiceError("A refund for this payment is already in progress or needs review.", 409);
    }

    const allocated = reservedAmount(currentRefunds);
    const paymentRemaining = Math.max(0, charge.amount - allocated);
    if (params.amount <= 0 || params.amount > paymentRemaining) {
      throw new RefundServiceError("Refund amount exceeds the remaining amount paid.", 400);
    }

    let wallet: typeof walletAccounts.$inferSelect | undefined;
    let walletUnits = 0;
    if (charge.paymentType === "wallet_deposit") {
      const [deposit] = await tx
        .select()
        .from(walletTransactions)
        .where(and(
          eq(walletTransactions.provider, "flutterwave"),
          eq(walletTransactions.providerReference, charge.providerReference),
          eq(walletTransactions.type, "deposit"),
          eq(walletTransactions.status, "completed"),
          eq(walletTransactions.userId, charge.userId),
        ))
        .limit(1);
      if (!deposit) {
        throw new RefundServiceError("The wallet deposit is not present in the local ledger.", 409);
      }
      [wallet] = await tx
        .select()
        .from(walletAccounts)
        .where(and(
          eq(walletAccounts.userId, charge.userId),
          eq(walletAccounts.currency, charge.currency),
        ))
        .for("update")
        .limit(1);
      if (!wallet) throw new RefundServiceError("The wallet account for this deposit no longer exists.", 409);

      walletUnits = toWalletAmountUnits(fromCurrencyMinorUnits(params.amount, charge.currency), charge.currency);
      const availableMinor = toCurrencyMinorUnits(fromWalletAmountUnits(wallet.balance, wallet.currency), charge.currency);
      if (params.amount > availableMinor) {
        throw new RefundServiceError("The refund exceeds the user's unused wallet balance.", 409);
      }
    }

    const refundId = uuidv4();
    const [refund] = await tx
      .insert(paymentRefunds)
      .values({
        id: refundId,
        userId: charge.userId,
        sourceEventId: charge.sourceEventId,
        providerTransactionId: charge.providerTransactionId,
        providerReference: charge.providerReference,
        paymentType: charge.paymentType,
        amount: params.amount,
        currency: charge.currency,
        reason: params.reason,
        status: "initiating",
        idempotencyKey: params.idempotencyKey,
        initiatedBy: params.initiatedBy,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoNothing({ target: paymentRefunds.idempotencyKey })
      .returning();
    if (!refund) {
      const [conflict] = await tx
        .select()
        .from(paymentRefunds)
        .where(eq(paymentRefunds.idempotencyKey, params.idempotencyKey))
        .limit(1);
      if (!conflict) throw new Error("Unable to create the refund record.");
      if (
        conflict.providerTransactionId !== params.providerTransactionId ||
        conflict.amount !== params.amount
      ) {
        throw new RefundServiceError("This request key was already used for a different refund.", 409);
      }
      return { refund: conflict, created: false, fullOriginalAmount: false };
    }

    if (wallet) {
      const [updatedWallet] = await tx
        .update(walletAccounts)
        .set({ balance: sql`${walletAccounts.balance} - ${walletUnits}`, updatedAt: new Date() })
        .where(and(eq(walletAccounts.id, wallet.id), gte(walletAccounts.balance, walletUnits)))
        .returning();
      if (!updatedWallet) throw new RefundServiceError("Wallet balance changed; refresh and try again.", 409);

      const walletTransactionId = uuidv4();
      await tx.insert(walletTransactions).values({
        id: walletTransactionId,
        walletId: wallet.id,
        userId: charge.userId,
        type: "refund",
        amount: -walletUnits,
        balanceBefore: wallet.balance,
        balanceAfter: updatedWallet.balance,
        currency: wallet.currency,
        status: "pending",
        provider: "flutterwave",
        providerReference: null,
        idempotencyKey: `wallet-refund:${refund.id}`,
        metadata: JSON.stringify({ providerTransactionId: charge.providerTransactionId }),
        createdAt: new Date(),
      });
      await tx
        .update(paymentRefunds)
        .set({ walletTransactionId, updatedAt: new Date() })
        .where(eq(paymentRefunds.id, refund.id));
    }

    return {
      refund,
      created: true,
      fullOriginalAmount: allocated === 0 && params.amount === charge.amount,
    };
  });
}

async function restoreWalletReservation(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  refund: typeof paymentRefunds.$inferSelect,
) {
  if (!refund.walletTransactionId) return;
  const [walletTransaction] = await tx
    .select()
    .from(walletTransactions)
    .where(eq(walletTransactions.id, refund.walletTransactionId))
    .for("update")
    .limit(1);
  if (!walletTransaction || walletTransaction.amount >= 0) return;

  const reversalKey = `refund-reversal:${refund.id}`;
  const [existingReversal] = await tx
    .select()
    .from(walletTransactions)
    .where(eq(walletTransactions.idempotencyKey, reversalKey))
    .limit(1);
  if (!existingReversal) {
    const [updatedWallet] = await tx
      .update(walletAccounts)
      .set({ balance: sql`${walletAccounts.balance} + ${-walletTransaction.amount}`, updatedAt: new Date() })
      .where(eq(walletAccounts.id, walletTransaction.walletId))
      .returning();
    if (!updatedWallet) throw new Error("Unable to restore the reserved wallet balance.");
    await tx.insert(walletTransactions).values({
      id: uuidv4(),
      walletId: walletTransaction.walletId,
      userId: walletTransaction.userId,
      type: "refund_reversal",
      amount: -walletTransaction.amount,
      balanceBefore: updatedWallet.balance + walletTransaction.amount,
      balanceAfter: updatedWallet.balance,
      currency: walletTransaction.currency,
      status: "completed",
      provider: null,
      providerReference: null,
      idempotencyKey: reversalKey,
      metadata: JSON.stringify({ refundId: refund.id }),
      createdAt: new Date(),
    });
  }
  await tx
    .update(walletTransactions)
    .set({ status: "failed" })
    .where(eq(walletTransactions.id, walletTransaction.id));
}

export async function updateRefundFromProvider(params: {
  refundId: string;
  providerRefund: ProviderRefund;
  disburseStatus?: string;
}) {
  return db.transaction(async (tx) => {
    const [refund] = await tx
      .select()
      .from(paymentRefunds)
      .where(eq(paymentRefunds.id, params.refundId))
      .for("update")
      .limit(1);
    if (!refund) throw new RefundServiceError("Refund record was not found.", 404);
    if (FINAL_REFUND_STATUSES.has(refund.status)) {
      return { refund, changed: false };
    }
    if (
      params.providerRefund.transactionId &&
      params.providerRefund.transactionId !== refund.providerTransactionId
    ) {
      throw new RefundServiceError("Provider refund does not match the original transaction.", 409);
    }

    const nextStatus = getRefundState(params.providerRefund.status, params.disburseStatus);
    if (nextStatus === "failed") {
      await restoreWalletReservation(tx, refund);
    } else if (refund.walletTransactionId) {
      await tx
        .update(walletTransactions)
        .set({ status: nextStatus === "completed" ? "completed" : "pending" })
        .where(eq(walletTransactions.id, refund.walletTransactionId));
    }

    const [updated] = await tx
      .update(paymentRefunds)
      .set({
        providerRefundId: params.providerRefund.id,
        providerStatus: params.providerRefund.status,
        status: nextStatus,
        updatedAt: new Date(),
      })
      .where(eq(paymentRefunds.id, refund.id))
      .returning();
    return { refund: updated ?? refund, changed: true };
  });
}

export async function failRefundBeforeProviderAcceptance(refundId: string, providerMessage: string) {
  return db.transaction(async (tx) => {
    const [refund] = await tx
      .select()
      .from(paymentRefunds)
      .where(eq(paymentRefunds.id, refundId))
      .for("update")
      .limit(1);
    if (!refund) throw new RefundServiceError("Refund record was not found.", 404);
    if (FINAL_REFUND_STATUSES.has(refund.status)) return { refund, changed: false };
    await restoreWalletReservation(tx, refund);
    const [updated] = await tx
      .update(paymentRefunds)
      .set({
        status: "failed",
        providerStatus: providerMessage,
        updatedAt: new Date(),
      })
      .where(eq(paymentRefunds.id, refund.id))
      .returning();
    return { refund: updated ?? refund, changed: true };
  });
}

export async function markRefundNeedsReview(refundId: string, providerMessage: string) {
  const [refund] = await db
    .update(paymentRefunds)
    .set({ status: "needs_review", providerStatus: providerMessage, updatedAt: new Date() })
    .where(and(
      eq(paymentRefunds.id, refundId),
      inArray(paymentRefunds.status, ["initiating", "processing"]),
    ))
    .returning();
  return refund ?? null;
}

export async function getRefundEmailDetails(refundId: string) {
  const [row] = await db
    .select({
      refund: paymentRefunds,
      userName: users.name,
      userEmail: users.email,
    })
    .from(paymentRefunds)
    .innerJoin(users, eq(paymentRefunds.userId, users.id))
    .where(eq(paymentRefunds.id, refundId))
    .limit(1);
  if (!row) return null;
  return {
    id: row.refund.id,
    userName: row.userName || "there",
    userEmail: row.userEmail,
    paymentType: row.refund.paymentType as RefundPaymentType,
    amount: fromCurrencyMinorUnits(row.refund.amount, row.refund.currency),
    currency: row.refund.currency,
    providerReference: row.refund.providerReference,
    providerRefundId: row.refund.providerRefundId,
    status: row.refund.status,
    initiatedEmailSentAt: row.refund.initiatedEmailSentAt,
    finalEmailSentAt: row.refund.finalEmailSentAt,
  };
}

export async function markRefundEmailSent(refundId: string, stage: "initiated" | "final") {
  const now = new Date();
  await db
    .update(paymentRefunds)
    .set(stage === "initiated"
      ? { initiatedEmailSentAt: now, updatedAt: now }
      : { finalEmailSentAt: now, updatedAt: now })
    .where(eq(paymentRefunds.id, refundId));
}

export async function sendRefundNotification(
  refundId: string,
  stage: "initiated" | "final",
  sendEmail: (details: NonNullable<Awaited<ReturnType<typeof getRefundEmailDetails>>>, stage: "initiated" | "completed" | "failed") => Promise<void>,
) {
  const details = await getRefundEmailDetails(refundId);
  if (!details) throw new RefundServiceError("Refund email recipient was not found.", 404);
  if (stage === "initiated") {
    if (details.initiatedEmailSentAt) return;
    await sendEmail(details, "initiated");
    await markRefundEmailSent(refundId, "initiated");
    return;
  }
  if (details.finalEmailSentAt || !FINAL_REFUND_STATUSES.has(details.status)) return;
  await sendEmail(details, details.status === "completed" ? "completed" : "failed");
  await markRefundEmailSent(refundId, "final");
}

export function refundStatusFromProviderStatus(status: string, disburseStatus?: string) {
  return getRefundState(status, disburseStatus);
}

export async function getRefundByProviderRefundId(providerRefundId: string) {
  const [refund] = await db
    .select()
    .from(paymentRefunds)
    .where(eq(paymentRefunds.providerRefundId, providerRefundId))
    .limit(1);
  return refund ?? null;
}

export async function getRefundByProviderTransactionId(providerTransactionId: string) {
  const [refund] = await db
    .select()
    .from(paymentRefunds)
    .where(and(
      eq(paymentRefunds.providerTransactionId, providerTransactionId),
      inArray(paymentRefunds.status, ["initiating", "processing", "needs_review"]),
    ))
    .limit(1);
  return refund ?? null;
}

export async function getRefundById(refundId: string) {
  const [refund] = await db
    .select()
    .from(paymentRefunds)
    .where(eq(paymentRefunds.id, refundId))
    .limit(1);
  return refund ?? null;
}

export async function getRefundCandidateByTransactionId(transactionId: string) {
  const [event] = await db
    .select()
    .from(billingEvents)
    .where(and(
      eq(billingEvents.providerEventId, `flutterwave:charge.completed:${transactionId}`),
      eq(billingEvents.provider, "flutterwave"),
      eq(billingEvents.eventType, "charge.completed"),
    ))
    .limit(1);
  return event ? parseRefundCharge(event) : null;
}

export function isFinalRefundStatus(status: string) {
  return FINAL_REFUND_STATUSES.has(status);
}
