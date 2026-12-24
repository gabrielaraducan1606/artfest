// backend/src/config/subscriptionInvoicing.js
//
// Facturile fiscale pentru abonamente. Implicit OPRIT.
//
// SUBSCRIPTION_INVOICING_MODE:
//   off       nimic (tabelul cererilor nu e atins);
//   record    plățile confirmate creează cereri, nu se emite nimic;
//   simulate  facturi de probă, fără SmartBill, doar pentru plăți Stripe TEST, în afara producției;
//   live      facturi reale în SmartBill, doar pentru plăți Stripe LIVE.
//
// Regimul fiscal NU are valori implicite: fără toate variabilele de mai jos, „live” se comportă ca
// „record”. Se completează doar după confirmarea contabilului.

import { isVerifiedLocalStripeTest } from "./localStripeTest.js";

const FISCAL_VARS = {
  series: "SUBSCRIPTION_INVOICE_SERIES",
  taxName: "SUBSCRIPTION_INVOICE_TAX_NAME",
  taxPercentage: "SUBSCRIPTION_INVOICE_TAX_PERCENT",
  paymentType: "SUBSCRIPTION_INVOICE_PAYMENT_TYPE",
};

export function invoicingSettings(env = process.env) {
  // nesetat: „off”, cu excepția mediului local DEV verificat, unde implicit e „simulate” (fără SmartBill)
  const requested = String(env.SUBSCRIPTION_INVOICING_MODE || (isVerifiedLocalStripeTest(env) ? "simulate" : "off")).toLowerCase();

  if (requested === "simulate") {
    return env.NODE_ENV === "production" ? { mode: "record", missing: [] } : { mode: "simulate", missing: [] };
  }
  if (requested === "record") return { mode: "record", missing: [] };
  if (requested !== "live") return { mode: "off", missing: [] };

  const missing = Object.values(FISCAL_VARS).filter((name) => !String(env[name] ?? "").trim());
  const taxPercentage = Number(env[FISCAL_VARS.taxPercentage]);
  if (!missing.includes(FISCAL_VARS.taxPercentage) && !(taxPercentage >= 0 && taxPercentage < 100)) {
    missing.push(FISCAL_VARS.taxPercentage);
  }
  if (String(env[FISCAL_VARS.series] ?? "").trim().length > 16) missing.push(FISCAL_VARS.series); // limita coloanei Invoice.series
  if (missing.length) return { mode: "record", missing };

  return {
    mode: "live",
    missing: [],
    fiscal: {
      series: env[FISCAL_VARS.series].trim(),
      taxName: env[FISCAL_VARS.taxName].trim(),
      taxPercentage,
      paymentType: env[FISCAL_VARS.paymentType].trim(),
    },
    // factura pentru diferența de upgrade are nevoie de o confirmare separată
    upgradesConfirmed: env.SUBSCRIPTION_INVOICE_UPGRADES_CONFIRMED === "true",
  };
}

export const invoicingEnabled = (env = process.env) => invoicingSettings(env).mode !== "off";
