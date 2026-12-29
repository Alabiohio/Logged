function planSuffix(planName: string): string {
  return planName
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
}

export function getFlutterwavePlanIdEnvName(planName: string): string {
  return `FLUTTERWAVE_PLAN_ID_${planSuffix(planName)}`;
}

export function getFlutterwavePlanId(planName: string): string | null {
  const suffix = planSuffix(planName);
  return process.env[getFlutterwavePlanIdEnvName(planName)]?.trim()
    || process.env[`FLUTTERWAVE_PAYMENT_PLAN_ID_${suffix}`]?.trim()
    || null;
}

export function getProviderPlanIdEnvName(planName: string, provider: string): string {
  return provider === "paystack"
    ? `PAYSTACK_PLAN_CODE_${planSuffix(planName)}`
    : getFlutterwavePlanIdEnvName(planName);
}

export function getProviderPlanId(planName: string, provider: string): string | null {
  if (provider === "flutterwave") {
    return getFlutterwavePlanId(planName);
  }
  const envName = getProviderPlanIdEnvName(planName, provider);
  return process.env[envName]?.trim() || null;
}
