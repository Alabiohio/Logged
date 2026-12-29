import { db } from "@/lib/db";
import { settings, plans } from "@/db/schema";
import { eq } from "drizzle-orm";
import { getUserSubscription } from "./subscription";

export type PlanLimits = {
  projects: number;
  logsPerMonth: number;
  retentionDays: number;
  paygEnabled: boolean;
};

export type BillingConfig = {
  billingEnabled: boolean;
  signupsEnabled: boolean;
  maintenanceMode: boolean;
  plans: Record<string, PlanLimits>;
  payg: {
    logsPerUnit: number;
    pricePerUnit: number;
  };
  legacyPayg: {
    pricePerUnit: number;
  };
  wallet: {
    currency: string;
    minimumDeposit: number;
  };
  legacyWallet: {
    minimumDeposit: number;
  };
};

export class BillingConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BillingConfigurationError";
  }
}

export function getBillingPeriodEnd(start: Date, interval: string): Date {
  const end = new Date(start);
  switch (interval) {
    case "daily":
      end.setUTCDate(end.getUTCDate() + 1);
      return end;
    case "weekly":
      end.setUTCDate(end.getUTCDate() + 7);
      return end;
    case "monthly":
    case "quarterly":
    case "biannually":
    case "annually": {
      const monthsToAdd = {
        monthly: 1,
        quarterly: 3,
        biannually: 6,
        annually: 12,
      }[interval];
      const dayOfMonth = end.getUTCDate();
      end.setUTCDate(1);
      end.setUTCMonth(end.getUTCMonth() + monthsToAdd);
      const lastDayOfMonth = new Date(
        Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)
      ).getUTCDate();
      end.setUTCDate(Math.min(dayOfMonth, lastDayOfMonth));
      return end;
    }
    default:
      throw new BillingConfigurationError(`Unsupported billing interval "${interval}".`);
  }
}

export function toCurrencyMinorUnits(amount: number, currency: string): number {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new BillingConfigurationError("Currency amount must be a non-negative finite number.");
  }
  const formatter = new Intl.NumberFormat("en", { style: "currency", currency });
  const multiplier = 10 ** (formatter.resolvedOptions().maximumFractionDigits ?? 2);
  const minorUnits = amount * multiplier;
  const roundedMinorUnits = Math.round(minorUnits);
  const roundingTolerance = Number.EPSILON * Math.max(1, Math.abs(minorUnits)) * 4;
  if (
    !Number.isSafeInteger(roundedMinorUnits) ||
    Math.abs(minorUnits - roundedMinorUnits) > roundingTolerance
  ) {
    throw new BillingConfigurationError("Currency amount is outside the supported range.");
  }
  return roundedMinorUnits;
}

export function fromCurrencyMinorUnits(amount: number, currency: string): number {
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new BillingConfigurationError("Currency minor-unit amount must be a non-negative safe integer.");
  }
  const formatter = new Intl.NumberFormat("en", { style: "currency", currency });
  const multiplier = 10 ** (formatter.resolvedOptions().maximumFractionDigits ?? 2);
  return amount / multiplier;
}

function requiredSetting(
  settingsByKey: Map<string, string>,
  key: string
): string {
  const value = settingsByKey.get(key)?.trim();
  if (!value) {
    throw new BillingConfigurationError(`Required billing setting "${key}" is missing.`);
  }
  return value;
}

function parseBooleanSetting(value: string, key: string): boolean {
  if (value.toLowerCase() === "true") return true;
  if (value.toLowerCase() === "false") return false;
  throw new BillingConfigurationError(`Billing setting "${key}" must be true or false.`);
}

function parsePositiveIntegerSetting(value: string, key: string): number {
  if (!/^[1-9]\d*$/.test(value)) {
    throw new BillingConfigurationError(`Billing setting "${key}" must be a positive integer.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new BillingConfigurationError(`Billing setting "${key}" is outside the supported range.`);
  }
  return parsed;
}

function parsePositiveCurrencyAmount(value: string, key: string, currency: string): number {
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) {
    throw new BillingConfigurationError(`Billing setting "${key}" must be a positive currency amount.`);
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new BillingConfigurationError(`Billing setting "${key}" must be a positive currency amount.`);
  }
  const multiplier = 10 ** (
    new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2
  );
  if (!Number.isSafeInteger(parsed * multiplier)) {
    throw new BillingConfigurationError(
      `Billing setting "${key}" has unsupported precision for ${currency}.`
    );
  }
  return parsed;
}

function parseCurrencySetting(value: string, key: string): string {
  const currency = value.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new BillingConfigurationError(`Billing setting "${key}" must be a three-letter ISO currency code.`);
  }
  try {
    new Intl.NumberFormat("en", { style: "currency", currency });
  } catch {
    throw new BillingConfigurationError(`Billing setting "${key}" must be a supported ISO currency code.`);
  }
  return currency;
}

function readPlanLimits(
  planName: string,
  plan: typeof plans.$inferSelect | undefined
): PlanLimits {
  if (!plan) {
    throw new BillingConfigurationError(`Required "${planName}" plan configuration is missing.`);
  }

  const limits = {
    projects: plan.projectLimit,
    logsPerMonth: plan.includedLogs,
    retentionDays: plan.retentionDays,
  };
  for (const [field, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new BillingConfigurationError(
        `The "${planName}" plan has an invalid ${field} configuration.`
      );
    }
  }
  if (typeof plan.paygEnabled !== "boolean") {
    throw new BillingConfigurationError(
      `The "${planName}" plan has an invalid PAYG eligibility configuration.`
    );
  }
  return { ...limits, paygEnabled: plan.paygEnabled };
}

export async function getBillingEnabled(): Promise<boolean> {
  const rows = await db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, "billing_enabled"))
    .limit(1);

  if (!rows[0]) {
    throw new BillingConfigurationError('Required billing setting "billing_enabled" is missing.');
  }
  return parseBooleanSetting(rows[0].value, "billing_enabled");
}

export async function getBillingConfig(): Promise<BillingConfig> {
  const [dbSettings, dbPlans] = await Promise.all([
    db.select({ key: settings.key, value: settings.value }).from(settings),
    db.select().from(plans),
  ]);
  const settingsByKey = new Map(dbSettings.map((setting) => [setting.key, setting.value]));
  const plansByName = new Map(dbPlans.map((plan) => [plan.name, plan]));
  if (!plansByName.has("free")) {
    throw new BillingConfigurationError('Required "free" plan configuration is missing.');
  }
  const configuredPlans = Object.fromEntries(
    dbPlans.map((plan) => [plan.name, readPlanLimits(plan.name, plan)])
  );
  const walletCurrency = parseCurrencySetting(
    requiredSetting(settingsByKey, "wallet_currency"),
    "wallet_currency"
  );

  return {
    billingEnabled: parseBooleanSetting(
      requiredSetting(settingsByKey, "billing_enabled"),
      "billing_enabled"
    ),
    signupsEnabled: parseBooleanSetting(
      requiredSetting(settingsByKey, "signups_enabled"),
      "signups_enabled"
    ),
    maintenanceMode: parseBooleanSetting(
      requiredSetting(settingsByKey, "maintenance_mode"),
      "maintenance_mode"
    ),
    plans: configuredPlans,
    payg: {
      logsPerUnit: parsePositiveIntegerSetting(
        requiredSetting(settingsByKey, "payg_logs_per_unit"),
        "payg_logs_per_unit"
      ),
      pricePerUnit: parsePositiveCurrencyAmount(
        requiredSetting(settingsByKey, "payg_price_per_unit"),
        "payg_price_per_unit",
        walletCurrency
      ),
    },
    legacyPayg: {
      pricePerUnit: parsePositiveIntegerSetting(
        requiredSetting(settingsByKey, "legacy_payg_price_per_unit_ngn"),
        "legacy_payg_price_per_unit_ngn"
      ),
    },
    wallet: {
      currency: walletCurrency,
      minimumDeposit: parsePositiveIntegerSetting(
        requiredSetting(settingsByKey, "minimum_wallet_deposit"),
        "minimum_wallet_deposit"
      ),
    },
    legacyWallet: {
      minimumDeposit: parsePositiveIntegerSetting(
        requiredSetting(settingsByKey, "legacy_wallet_minimum_deposit_ngn"),
        "legacy_wallet_minimum_deposit_ngn"
      ),
    },
  };
}

export async function getUserBillingCurrency(userId: string): Promise<string> {
  const [config, subscription] = await Promise.all([
    getBillingConfig(),
    getUserSubscription(userId),
  ]);
  if (
    subscription &&
    subscription.subscription.status !== "expired" &&
    subscription.plan.price > 0 &&
    subscription.subscription.paymentProvider === "paystack" &&
    subscription.subscription.billingCurrency === "NGN"
  ) {
    return "NGN";
  }
  return config.wallet.currency;
}

export function getMinimumWalletDeposit(config: BillingConfig, currency: string): number {
  return currency === "NGN" && config.wallet.currency !== "NGN"
    ? config.legacyWallet.minimumDeposit
    : config.wallet.minimumDeposit;
}

export function getPaygRateForSubscription(
  config: BillingConfig,
  subscription: Awaited<ReturnType<typeof getUserSubscription>>
): { currency: string; pricePerUnit: number } {
  if (
    subscription &&
    subscription.subscription.status !== "expired" &&
    subscription.plan.price > 0 &&
    subscription.subscription.paymentProvider === "paystack" &&
    subscription.subscription.billingCurrency === "NGN"
  ) {
    return { currency: "NGN", pricePerUnit: config.legacyPayg.pricePerUnit };
  }
  return { currency: config.wallet.currency, pricePerUnit: config.payg.pricePerUnit };
}
