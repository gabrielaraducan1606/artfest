// backend/src/services/ai/aiCreditFlags.js
//
// Comutatoarele portofelului de credite AI (docs/credite-ai-analiza.md §15).
//
//  - AI_CREDIT_DEBIT=on: debitarea creditelor la acțiunile AI taxabile. IMPLICIT OPRITĂ. Pe un server publicat
//    (NODE_ENV=production / Render / Vercel) cere în plus aprobarea explicită AI_CREDIT_PRODUCTION_DEBIT=approved.
//
// Activarea în producție (pregătită, NEFOLOSITĂ azi): fiecare etapă are aprobarea ei, cu valoarea exactă
// „approved” (nu true/on/1, ca să nu se activeze din greșeală):
//    AI_CREDIT_PRODUCTION_DEBIT=approved     debitarea creditelor (+ AI_CREDIT_DEBIT=on)
//    AI_CREDIT_PRODUCTION_PURCHASE=approved  cumpărarea pachetelor (+ condițiile din aiCreditPurchases.js)
//    AI_CREDIT_LIVE_INVOICING=approved       facturile reale SmartBill (aiCreditInvoices.js, regimul fiscal aprobat)
//  - AI_CREDIT_WALLET_UI=on|off: secțiunea „Creditele tale AI” (dashboard + asistent) și alocarea lunară.
//    Implicit: vizibilă local, ascunsă pe serverele publicate.
//  - AI_CREDIT_PURCHASE_AVAILABLE: cumpărarea pachetelor (plata nu e conectată; Stripe neatins).

export const AI_CREDIT_PURCHASE_AVAILABLE = false;

export function isDeployedEnv(env = process.env) {
  if (String(env.NODE_ENV ?? "").trim().toLowerCase() === "production") return true;
  return Boolean(env.RENDER || env.RENDER_SERVICE_ID || env.VERCEL);
}

export const PRODUCTION_APPROVAL_VALUE = "approved";

/** Aprobarea explicită a unei etape pentru serverele publicate: doar valoarea exactă „approved”. */
export function isProductionApproved(env, name) {
  return String(env?.[name] ?? "").trim() === PRODUCTION_APPROVAL_VALUE;
}

export function isAiCreditDebitActive(env = process.env) {
  if (String(env.AI_CREDIT_DEBIT ?? "").trim().toLowerCase() !== "on") return false;
  return !isDeployedEnv(env) || isProductionApproved(env, "AI_CREDIT_PRODUCTION_DEBIT");
}

export function isAiCreditWalletVisible(env = process.env) {
  const v = String(env.AI_CREDIT_WALLET_UI ?? "").trim().toLowerCase();
  if (v === "off") return false;
  if (v === "on") return true;
  return !isDeployedEnv(env);
}
