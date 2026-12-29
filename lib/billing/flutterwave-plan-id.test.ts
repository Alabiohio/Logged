import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { getFlutterwavePlanId } from "./flutterwave-plan-id";

const originalPlanId = process.env.FLUTTERWAVE_PLAN_ID;
const originalPlusPlanId = process.env.FLUTTERWAVE_PLAN_ID_PLUS;
const originalPaymentPlanId = process.env.FLUTTERWAVE_PAYMENT_PLAN_ID_PLUS;

afterEach(() => {
  if (originalPlanId === undefined) delete process.env.FLUTTERWAVE_PLAN_ID;
  else process.env.FLUTTERWAVE_PLAN_ID = originalPlanId;
  if (originalPlusPlanId === undefined) delete process.env.FLUTTERWAVE_PLAN_ID_PLUS;
  else process.env.FLUTTERWAVE_PLAN_ID_PLUS = originalPlusPlanId;
  if (originalPaymentPlanId === undefined) delete process.env.FLUTTERWAVE_PAYMENT_PLAN_ID_PLUS;
  else process.env.FLUTTERWAVE_PAYMENT_PLAN_ID_PLUS = originalPaymentPlanId;
});

test("Flutterwave Plus requires a plan-specific payment plan ID", () => {
  delete process.env.FLUTTERWAVE_PLAN_ID_PLUS;
  delete process.env.FLUTTERWAVE_PAYMENT_PLAN_ID_PLUS;
  process.env.FLUTTERWAVE_PLAN_ID = "legacy-plan-id";

  assert.equal(getFlutterwavePlanId("plus"), null);

  process.env.FLUTTERWAVE_PLAN_ID_PLUS = "usd-plan-id";
  assert.equal(getFlutterwavePlanId("plus"), "usd-plan-id");
});
