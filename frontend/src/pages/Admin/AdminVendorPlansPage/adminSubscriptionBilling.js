// src/pages/Admin/AdminVendorPlansPage/adminSubscriptionBilling.js
// Textele și regulile de afișare pentru oferta de lansare și facturile de abonament. Fără JSX.

export const lei = (cents) => `${(cents / 100).toLocaleString("ro-RO", { maximumFractionDigits: 2 })} lei`;

export const CLAIM_LABELS = { RESERVED: "rezervat, plată în curs", USED: "loc folosit", RELEASED: "eliberat, plată nefinalizată" };

export const REQUEST_LABELS = {
  PENDING: "În așteptare",
  ISSUING: "Se emite",
  ISSUED: "Emisă",
  FAILED: "Eșuată",
  NEEDS_REVIEW: "De verificat manual",
};

export const kindLabel = (kind) =>
  ({ subscription_create: "prima plată", subscription_cycle: "reînnoire", subscription_update: "schimbare de plan" })[kind] || "plată";

export function invoicingModeText({ mode, missing = [] }) {
  if (missing.length) return `Emiterea reală este cerută, dar lipsesc sau nu sunt valide: ${missing.join(", ")}. Plățile sunt doar înregistrate.`;
  return {
    off: "Facturarea abonamentelor este oprită. Nu se înregistrează și nu se emite nimic.",
    record: "Plățile sunt înregistrate, dar nu se emite nicio factură.",
    simulate: "Simulare: se creează facturi de probă, fără valoare fiscală, fără SmartBill.",
    live: "Facturile se emit în SmartBill, pentru plățile reale.",
  }[mode];
}

/** Ce poate face Admin cu o cerere. După un răspuns pierdut, reîncercarea cere confirmare. */
export const requestActions = ({ status, livemode }, mode) => ({
  retry: ["FAILED", "NEEDS_REVIEW"].includes(status),
  confirm: status === "NEEDS_REVIEW",
  link: mode === "live" && livemode && ["FAILED", "NEEDS_REVIEW"].includes(status),
});

/* Ultima zi a ofertei, inclusiv, în ora locală a Adminului. */
export const endOfDayIso = (day) => (day ? new Date(`${day}T23:59:59`).toISOString() : null);

export function toDateInput(value) {
  if (!value) return "";
  const d = new Date(value);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
}
