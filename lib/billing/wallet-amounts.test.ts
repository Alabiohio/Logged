import assert from "node:assert/strict";
import { test } from "node:test";
import { fromWalletAmountUnits, toWalletAmountUnits } from "./wallet-amounts";

test("USD wallet amounts use cents while legacy NGN amounts stay in whole naira", () => {
  assert.equal(toWalletAmountUnits(0.45, "USD"), 45);
  assert.equal(fromWalletAmountUnits(45, "USD"), 0.45);
  assert.equal(toWalletAmountUnits(500, "NGN"), 500);
  assert.equal(fromWalletAmountUnits(500, "NGN"), 500);
});

test("USD wallet amount conversion rejects fractions smaller than one cent", () => {
  assert.throws(() => toWalletAmountUnits(0.451, "USD"));
});
