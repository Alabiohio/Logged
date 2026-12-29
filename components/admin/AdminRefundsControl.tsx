"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertCircle, CheckCircle2, RefreshCw, RotateCcw } from "lucide-react";

interface RefundRecord {
  id: string;
  amount: number;
  currency: string;
  reason: string;
  status: string;
  providerStatus: string | null;
  providerRefundId: string | null;
  createdAt: string;
  initiatedEmailSent: boolean;
  finalEmailSent: boolean;
}

interface RefundCandidate {
  sourceEventId: string;
  providerTransactionId: string;
  providerReference: string;
  userId: string;
  userName: string;
  userEmail: string;
  paymentType: "subscription" | "wallet_deposit";
  amount: number;
  amountMinor: number;
  refundedAmount: number;
  refundedAmountMinor: number;
  maxRefundable: number;
  maxRefundableMinor: number;
  currency: string;
  canRefund: boolean;
  refunds: RefundRecord[];
}

function formatCurrency(amount: number, currency: string): string {
  return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(amount);
}

function getCurrencyMultiplier(currency: string): number {
  const digits = new Intl.NumberFormat("en", { style: "currency", currency })
    .resolvedOptions().maximumFractionDigits ?? 2;
  return 10 ** digits;
}

function amountInputValue(amountMinor: number, currency: string): string {
  const multiplier = getCurrencyMultiplier(currency);
  const digits = Math.log10(multiplier);
  return (amountMinor / multiplier).toFixed(digits);
}

function getRefundStatusLabel(status: string): string {
  if (status === "completed") return "Completed";
  if (status === "failed") return "Failed";
  if (status === "needs_review") return "Needs review";
  if (status === "initiating") return "Submitting";
  return "Processing";
}

export default function AdminRefundsControl() {
  const [payments, setPayments] = useState<RefundCandidate[]>([]);
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const fetchPayments = useCallback(async () => {
    try {
      setError(null);
      const response = await fetch("/api/admin/refunds");
      const data = await response.json() as { payments?: RefundCandidate[]; error?: string };
      if (!response.ok) {
        setError(data.error || "Unable to load refundable payments.");
        return;
      }
      setPayments(data.payments ?? []);
      setAmounts((current) => {
        const next = { ...current };
        for (const payment of data.payments ?? []) {
          if (next[payment.providerTransactionId] === undefined) {
            next[payment.providerTransactionId] = amountInputValue(payment.maxRefundableMinor, payment.currency);
          }
        }
        return next;
      });
    } catch {
      setError("Network error loading refundable payments.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void Promise.resolve().then(fetchPayments);
  }, [fetchPayments]);

  const refreshRefund = async (refundId: string) => {
    setActiveId(refundId);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch("/api/admin/refunds", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "refresh", refundId }),
      });
      const data = await response.json() as { status?: string; error?: string };
      if (!response.ok) {
        setError(data.error || "Unable to refresh this refund.");
        return;
      }
      setNotice(`Refund status: ${getRefundStatusLabel(data.status ?? "processing")}.`);
      await fetchPayments();
    } catch {
      setError("Network error refreshing this refund.");
    } finally {
      setActiveId(null);
    }
  };

  const startRefund = async (payment: RefundCandidate) => {
    const rawAmount = Number(amounts[payment.providerTransactionId] ?? "");
    const amountMinor = rawAmount * getCurrencyMultiplier(payment.currency);
    const reason = (reasons[payment.providerTransactionId] ?? "").trim();
    if (
      !Number.isSafeInteger(amountMinor) ||
      amountMinor <= 0 ||
      amountMinor > payment.maxRefundableMinor
    ) {
      setError("Enter a refund amount within the refundable limit shown.");
      return;
    }
    if (reason.length < 3 || reason.length > 500) {
      setError("Add a short reason between 3 and 500 characters.");
      return;
    }

    const amount = formatCurrency(amountMinor / getCurrencyMultiplier(payment.currency), payment.currency);
    if (!window.confirm(`Issue a ${amount} refund to ${payment.userEmail}? This will refund the original Flutterwave payment.`)) {
      return;
    }

    setActiveId(payment.providerTransactionId);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch("/api/admin/refunds", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providerTransactionId: payment.providerTransactionId,
          amountMinor,
          reason,
          idempotencyKey: crypto.randomUUID(),
        }),
      });
      const data = await response.json() as { success?: boolean; status?: string; message?: string; error?: string; details?: string };
      if (!response.ok) {
        setError(data.details || data.error || "Unable to issue this refund.");
        await fetchPayments();
        return;
      }
      setNotice(data.message || `Refund status: ${getRefundStatusLabel(data.status ?? "processing")}.`);
      setReasons((current) => ({ ...current, [payment.providerTransactionId]: "" }));
      setAmounts((current) => {
        const next = { ...current };
        delete next[payment.providerTransactionId];
        return next;
      });
      await fetchPayments();
    } catch {
      setError("Network error submitting this refund. Refresh the list before trying again.");
    } finally {
      setActiveId(null);
    }
  };

  if (loading) {
    return (
      <div className="space-y-4 rounded-2xl border border-border bg-glass p-6 shadow-sm backdrop-blur-sm">
        <div className="h-6 w-48 animate-pulse rounded bg-border" />
        <div className="h-20 w-full animate-pulse rounded-xl bg-border/50" />
      </div>
    );
  }

  return (
    <div className="space-y-5 rounded-2xl border border-border bg-glass p-5 shadow-sm backdrop-blur-sm sm:p-6">
      <header className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <div>
          <div className="flex items-center gap-2">
            <RotateCcw className="h-5 w-5 text-primary" />
            <h2 className="text-lg font-black tracking-tight text-text">Flutterwave refunds</h2>
          </div>
          <p className="mt-1 text-xs text-text-secondary">
            Support-approved refunds for subscriptions and unused wallet deposits. Subscription access remains through the paid period.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void fetchPayments()}
          className="inline-flex items-center justify-center gap-2 rounded-xl border border-border px-3 py-2 text-xs font-semibold text-text-secondary hover:border-primary/40 hover:text-text"
        >
          <RefreshCw className="h-3.5 w-3.5" /> Refresh list
        </button>
      </header>

      <div className="rounded-xl border border-warning/20 bg-warning/10 p-3 text-xs leading-5 text-warning">
        Wallet refunds are capped at the current unused balance. Partial refunds must be enabled in the Flutterwave dashboard before they can be issued.
      </div>

      {error && (
        <div role="alert" className="flex items-center gap-2 rounded-xl border border-error/20 bg-error/10 p-3 text-sm text-error">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div role="status" className="flex items-center gap-2 rounded-xl border border-success/20 bg-success/10 p-3 text-sm text-success">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {payments.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-background-secondary p-6 text-sm text-text-secondary">
          No eligible processed Flutterwave payments were found. Refundable payments appear after the Flutterwave charge webhook is processed.
        </div>
      ) : (
        <div className="space-y-4">
          {payments.map((payment) => (
            <article key={payment.sourceEventId} className="space-y-4 rounded-xl border border-border bg-background/30 p-4">
              <div className="grid gap-3 text-sm sm:grid-cols-2 xl:grid-cols-4">
                <div>
                  <p className="text-xs text-text-muted">Customer</p>
                  <p className="font-semibold text-text">{payment.userName}</p>
                  <p className="break-all text-xs text-text-secondary">{payment.userEmail}</p>
                </div>
                <div>
                  <p className="text-xs text-text-muted">Payment</p>
                  <p className="font-semibold text-text">
                    {payment.paymentType === "subscription" ? "Subscription" : "Wallet deposit"}
                  </p>
                  <p className="text-xs text-text-secondary">
                    {formatCurrency(payment.amount, payment.currency)} paid · {formatCurrency(payment.refundedAmount, payment.currency)} refunded
                  </p>
                </div>
                <div>
                  <p className="text-xs text-text-muted">Flutterwave reference</p>
                  <p className="break-all font-mono text-xs text-text-secondary">{payment.providerReference}</p>
                </div>
                <div>
                  <p className="text-xs text-text-muted">Refundable now</p>
                  <p className="font-bold text-text">{formatCurrency(payment.maxRefundable, payment.currency)}</p>
                </div>
              </div>

              {payment.refunds.length > 0 && (
                <div className="space-y-2 border-t border-border/60 pt-3">
                  {payment.refunds.map((refund) => (
                    <div key={refund.id} className="flex flex-col justify-between gap-2 text-xs sm:flex-row sm:items-center">
                      <p className="text-text-secondary">
                        {formatCurrency(refund.amount, refund.currency)} · {getRefundStatusLabel(refund.status)}
                        {refund.providerStatus ? ` (${refund.providerStatus})` : ""}
                      </p>
                      {refund.providerRefundId && refund.status !== "completed" && refund.status !== "failed" && (
                        <button
                          type="button"
                          onClick={() => void refreshRefund(refund.id)}
                          disabled={activeId === refund.id}
                          className="inline-flex items-center gap-1 self-start font-semibold text-primary hover:text-primary-hover disabled:opacity-50 sm:self-auto"
                        >
                          <RefreshCw className="h-3 w-3" />
                          {activeId === refund.id ? "Checking..." : "Refresh status"}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {payment.canRefund ? (
                <div className="grid gap-3 border-t border-border/60 pt-4 sm:grid-cols-[1fr_1.5fr_auto] sm:items-end">
                  <label className="space-y-1.5 text-xs font-semibold text-text-secondary">
                    Refund amount ({payment.currency})
                    <input
                      type="number"
                      min="0"
                      max={payment.maxRefundable}
                      step={1 / getCurrencyMultiplier(payment.currency)}
                      value={amounts[payment.providerTransactionId] ?? ""}
                      onChange={(event) => setAmounts((current) => ({
                        ...current,
                        [payment.providerTransactionId]: event.target.value,
                      }))}
                      className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm text-text outline-none focus:border-primary"
                    />
                  </label>
                  <label className="space-y-1.5 text-xs font-semibold text-text-secondary">
                    Internal reason
                    <input
                      type="text"
                      maxLength={500}
                      value={reasons[payment.providerTransactionId] ?? ""}
                      onChange={(event) => setReasons((current) => ({
                        ...current,
                        [payment.providerTransactionId]: event.target.value,
                      }))}
                      placeholder="Approved refund reason"
                      className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm text-text outline-none focus:border-primary"
                    />
                  </label>
                  <button
                    type="button"
                    onClick={() => void startRefund(payment)}
                    disabled={activeId === payment.providerTransactionId || payment.maxRefundableMinor <= 0}
                    className="inline-flex items-center justify-center gap-2 rounded-xl bg-primary px-4 py-2.5 text-xs font-bold text-white transition hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {activeId === payment.providerTransactionId ? "Submitting..." : "Issue refund"}
                  </button>
                </div>
              ) : (
                <p className="border-t border-border/60 pt-3 text-xs text-text-muted">
                  {payment.refunds.some((refund) => ["initiating", "processing", "needs_review"].includes(refund.status))
                    ? "This payment already has a refund in progress or awaiting review."
                    : "No refundable amount remains under the current wallet-balance and payment limits."}
                </p>
              )}
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
