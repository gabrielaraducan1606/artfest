// src/features/aiCredits/planAiCredits.test.js
// Creditele AI din planurile tarifare vin din configurarea din Admin; implicit 20 / 100 / 300.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AI_MONTHLY_CREDITS_ROW,
  PLAN_ALLOWANCES_URL,
  comparisonGroupsWithAiCredits,
  normalizePlanAiCredits,
  planCreditsText,
  plansWithAiCredits,
} from "./planAiCredits.js";
import { COMPARISON_GROUPS, PROPOSED_AI_CREDITS, SUBSCRIPTION_PLANS } from "../../pages/Vendor/Subscription/subscriptionPlansContent.js";

const creditsRow = (groups) => groups.flatMap((g) => g.rows).find((r) => r.key === AI_MONTHLY_CREDITS_ROW);

test("valorile implicite rămân 20 / 100 / 300 până răspunde serverul sau dacă cererea eșuează", () => {
  assert.equal(PLAN_ALLOWANCES_URL, "/api/vendor/ai-credits/plan-allowances");
  assert.deepEqual(PROPOSED_AI_CREDITS, { basic: 20, pro: 100, business: 300 });
  assert.deepEqual(normalizePlanAiCredits(null, PROPOSED_AI_CREDITS), PROPOSED_AI_CREDITS);
  assert.deepEqual(normalizePlanAiCredits({ enabled: false }, PROPOSED_AI_CREDITS), PROPOSED_AI_CREDITS);
  assert.deepEqual(plansWithAiCredits(SUBSCRIPTION_PLANS, PROPOSED_AI_CREDITS).map((p) => p.aiCredits), [20, 100, 300]);
  assert.deepEqual(creditsRow(comparisonGroupsWithAiCredits(COMPARISON_GROUPS, SUBSCRIPTION_PLANS, PROPOSED_AI_CREDITS)).values, ["20 credite", "100 credite", "300 credite"]);
});

test("modificarea din Admin se vede în cardurile planurilor și în tabelul de comparație", () => {
  const credits = normalizePlanAiCredits({ planMonthlyCredits: { basic: 1, pro: 150, business: 500 } }, PROPOSED_AI_CREDITS);
  assert.deepEqual(credits, { basic: 1, pro: 150, business: 500 });
  assert.deepEqual(plansWithAiCredits(SUBSCRIPTION_PLANS, credits).map((p) => p.aiCredits), [1, 150, 500]);
  const groups = comparisonGroupsWithAiCredits(COMPARISON_GROUPS, SUBSCRIPTION_PLANS, credits);
  assert.deepEqual(creditsRow(groups).values, ["1 credit", "150 credite", "500 credite"]);
  // restul tabelului și conținutul original rămân neschimbate
  assert.equal(groups.length, COMPARISON_GROUPS.length);
  assert.deepEqual(creditsRow(COMPARISON_GROUPS).values, ["20 credite", "100 credite", "300 credite"]);
  assert.deepEqual(SUBSCRIPTION_PLANS.map((p) => p.aiCredits), [20, 100, 300]);
});

test("valorile invalide sau lipsă păstrează implicitul planului respectiv; 0 e valid", () => {
  const credits = normalizePlanAiCredits({ planMonthlyCredits: { basic: 0, pro: "x", business: -3, enterprise: 9 } }, PROPOSED_AI_CREDITS);
  assert.deepEqual(credits, { basic: 0, pro: 100, business: 300 });
  assert.equal(planCreditsText(0), "0 credite");
});
