// Rulare: node --test src/pages/Admin/AdminVendorPlansPage/onboardingInterest.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { BUSINESS_DOMAINS, ONBOARDING_PLAN_CODES, SITE_TYPES } from "../../../../../backend/src/config/vendorOnboarding.js";
import { DOMAIN_LABELS, INTEREST_LABELS, SITE_TYPE_LABELS, activePlanLabel, filterOptions } from "./onboardingInterest.js";

test("fiecare opțiune din backend are etichetă", () => {
  assert.deepEqual(Object.keys(DOMAIN_LABELS), Object.keys(BUSINESS_DOMAINS));
  assert.deepEqual(Object.keys(SITE_TYPE_LABELS), Object.keys(SITE_TYPES));
  assert.deepEqual(Object.keys(INTEREST_LABELS), ONBOARDING_PLAN_CODES);
});

test("planul activ spune dacă e achitat; filtrele arată numărul de furnizori", () => {
  assert.equal(activePlanLabel({ name: "Basic", billing: "free" }), "Basic, gratuit");
  assert.equal(activePlanLabel({ name: "Pro", billing: "paid" }), "Pro, achitat");
  assert.equal(activePlanLabel({ name: "Pro", billing: "granted" }), "Pro, acordat, fără plată");
  assert.deepEqual(filterOptions({ basic: 2, pro: 3 }).map((o) => o.label), ["Toți (5)", "Basic (2)", "Pro (3)", "Business (0)"]);
});
