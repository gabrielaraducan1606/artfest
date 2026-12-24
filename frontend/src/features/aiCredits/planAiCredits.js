// src/features/aiCredits/planAiCredits.js
//
// Creditele AI lunare afișate în planurile tarifare (onboarding, „Servicii și abonamente”, pagina de abonament).
// Valorile vin din configurarea efectivă din Admin (GET /api/vendor/ai-credits/plan-allowances); până la răspuns
// sau dacă cererea eșuează rămân valorile implicite din subscriptionPlansContent.js (20 / 100 / 300).

import { AI_CREDITS_BASE } from "./aiCreditsView.js";

export const PLAN_ALLOWANCES_URL = `${AI_CREDITS_BASE}/plan-allowances`;

/** Rândul din tabelul de comparație care se completează cu creditele efective. */
export const AI_MONTHLY_CREDITS_ROW = "aiMonthlyCredits";
/** Rândul creditelor suplimentare: disponibil doar când serverul spune că se pot cumpăra. */
export const AI_EXTRA_CREDITS_ROW = "aiExtraCredits";

/** Răspunsul serverului -> { basic, pro, business }; orice valoare lipsă sau invalidă rămâne cea implicită. */
export function normalizePlanAiCredits(response, defaults) {
  const out = { ...defaults };
  // cumpărarea de credite efectiv pornită pe server (nu doar configurată)
  if (response?.purchaseAvailable === true) Object.defineProperty(out, "purchaseAvailable", { value: true, enumerable: false });
  const src = response?.planMonthlyCredits;
  if (!src || typeof src !== "object") return out;
  for (const plan of Object.keys(defaults)) {
    const n = Number(src[plan]);
    if (src[plan] !== null && src[plan] !== "" && Number.isInteger(n) && n >= 0) out[plan] = n;
  }
  return out;
}

export function planCreditsText(n) {
  return n === 1 ? "1 credit" : `${n} credite`;
}

/** Planurile cu aiCredits înlocuit de valoarea efectivă (restul neschimbat). */
export function plansWithAiCredits(plans, credits) {
  return plans.map((p) => (credits && Number.isInteger(credits[p.code]) ? { ...p, aiCredits: credits[p.code] } : p));
}

/** Grupurile tabelului de comparație, cu rândul creditelor lunare completat în ordinea planurilor. */
export function comparisonGroupsWithAiCredits(groups, plans, credits) {
  return groups.map((g) => ({
    ...g,
    rows: g.rows.map((row) =>
      row.key === AI_MONTHLY_CREDITS_ROW
        ? { ...row, values: plansWithAiCredits(plans, credits).map((p) => planCreditsText(p.aiCredits)) }
        : row.key === AI_EXTRA_CREDITS_ROW && credits?.purchaseAvailable === true
          ? { ...row, status: undefined }
          : row
    ),
  }));
}
