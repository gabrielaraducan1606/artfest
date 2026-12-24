import { test } from "node:test";
import assert from "node:assert/strict";
import { commissionCreditCarryEnabled, discountFullCoverageEnabled, platformDiscountRuleForNewOrders } from "./financialRules.js";

test("ambele comutatoare sunt OPRITE implicit și pornesc doar cu „true”", () => {
  assert.equal(discountFullCoverageEnabled({}), false);
  assert.equal(commissionCreditCarryEnabled({}), false);
  assert.equal(platformDiscountRuleForNewOrders({}), "capped");
  for (const v of ["1", "yes", "on", "", "false"]) {
    assert.equal(discountFullCoverageEnabled({ ARTFEST_DISCOUNT_FULL_COVERAGE_ENABLED: v }), false, v);
    assert.equal(commissionCreditCarryEnabled({ COMMISSION_CREDIT_CARRY_ENABLED: v }), false, v);
  }
  assert.equal(platformDiscountRuleForNewOrders({ ARTFEST_DISCOUNT_FULL_COVERAGE_ENABLED: "true" }), "full");
  assert.equal(commissionCreditCarryEnabled({ COMMISSION_CREDIT_CARRY_ENABLED: " TRUE " }), true);
});

test("comutatoarele sunt independente", () => {
  const env = { ARTFEST_DISCOUNT_FULL_COVERAGE_ENABLED: "true" };
  assert.deepEqual([discountFullCoverageEnabled(env), commissionCreditCarryEnabled(env)], [true, false]);
  const env2 = { COMMISSION_CREDIT_CARRY_ENABLED: "true" };
  assert.deepEqual([discountFullCoverageEnabled(env2), commissionCreditCarryEnabled(env2)], [false, true]);
});
