export function getPaystackPlanCodeEnvName(planName: string): string {
  const suffix = planName
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();

  return `PAYSTACK_PLAN_CODE_${suffix}`;
}

export function getPaystackPlanCode(planName: string): string | null {
  const envName = getPaystackPlanCodeEnvName(planName);
  return process.env[envName]?.trim() || null;
}
