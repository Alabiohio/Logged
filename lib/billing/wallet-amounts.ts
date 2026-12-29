function currencyUnitMultiplier(currency: string): number {
  const fractionDigits = new Intl.NumberFormat("en", {
    style: "currency",
    currency,
  }).resolvedOptions().maximumFractionDigits ?? 2;
  return 10 ** fractionDigits;
}

export function toWalletAmountUnits(amount: number, currency: string): number {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error("Wallet amount must be a non-negative finite number.");
  }

  // Existing NGN ledgers store whole naira; new USD ledgers store cents.
  const units = currency === "NGN" ? amount : amount * currencyUnitMultiplier(currency);
  if (!Number.isSafeInteger(units)) {
    throw new Error("Wallet amount has unsupported fractional precision or is outside the supported range.");
  }
  return units;
}

export function fromWalletAmountUnits(amount: number, currency: string): number {
  if (!Number.isSafeInteger(amount)) {
    throw new Error("Stored wallet amount must be a safe integer.");
  }
  return currency === "NGN" ? amount : amount / currencyUnitMultiplier(currency);
}
