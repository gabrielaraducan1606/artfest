// src/features/billing/billingLocality.js
//
// Județul și localitatea din „Setări -> Date facturare” (sursa unică a datelor de facturare) și revenirea
// în fluxul de abonament după completarea lor. Opționale la salvare; serverul le cere doar înainte de o
// achiziție nouă de abonament plătit. Aceeași regulă ca în backend/src/lib/billingLocality.js
// (verificat de billingLocality.test.js).

import COUNTIES_RO from "../../pages/Vendor/Onboarding/constants/countiesRo.js";

export const BUCHAREST = "București";
export const BUCHAREST_SECTORS = Object.freeze(["1", "2", "3", "4", "5", "6"].map((n) => `Sector ${n}`));
export const CITY_MAX = 120;
export { COUNTIES_RO };

const text = (value) => String(value ?? "").trim();

/** Erorile pentru județ / localitate; gol = necompletat, fără eroare. */
export function billingLocalityErrors({ county, city } = {}) {
  const c = text(county);
  const l = text(city);
  const errors = {};
  if (c && !COUNTIES_RO.includes(c)) errors.county = "Alege județul din listă.";
  if (l && (l.length < 2 || l.length > CITY_MAX)) errors.city = `Localitatea trebuie să aibă între 2 și ${CITY_MAX} de caractere.`;
  if (c === BUCHAREST && l && !BUCHAREST_SECTORS.includes(l)) errors.city = "Pentru București alege sectorul.";
  return errors;
}

/** La schimbarea județului: localitatea rămâne doar dacă e încă valabilă (sector <-> localitate). */
export function cityAfterCountyChange(previousCounty, nextCounty, city) {
  const wasBucharest = previousCounty === BUCHAREST;
  const isBucharest = nextCounty === BUCHAREST;
  return wasBucharest === isBucharest ? city : "";
}

/* ---------- datele lipsă pentru o achiziție nouă ---------- */

const MISSING_LABELS = {
  name: "denumirea",
  vatCode: "CUI-ul",
  address: "adresa",
  email: "emailul de facturare",
  county: "județul",
  city: "localitatea",
};

export function missingBillingText(missing = []) {
  const labels = missing.map((key) => MISSING_LABELS[key] || key);
  if (!labels.length) return "";
  return `Pentru factura abonamentului lipsesc din „Date facturare”: ${labels.join(", ")}. Completează-le în Setări, apoi revino la plată.`;
}

/* ---------- revenirea în fluxul de plată ---------- */

const PLANS = ["pro", "business"];
const cleanPeriod = (period) => (period === "year" ? "year" : "month");
const cleanOffer = (value) => {
  const cents = Number.parseInt(value, 10);
  return Number.isInteger(cents) && cents > 0 && cents < 10_000_000 ? cents : null;
};

/** Intenția de achiziție: planul, perioada și prețul promoțional văzut (în bani), dacă era o ofertă. */
export function purchaseIntent({ plan, period, offerPriceCents = null }) {
  if (!PLANS.includes(plan)) return null;
  return { plan, period: cleanPeriod(period), offerPriceCents: cleanOffer(offerPriceCents) };
}

function intentParams(intent) {
  const params = new URLSearchParams({ plan: intent.plan, period: intent.period });
  if (intent.offerPriceCents) params.set("offer", String(intent.offerPriceCents));
  return params;
}

/** Setări -> Date facturare, cu intenția de achiziție păstrată (doar adrese interne fixe). */
export function billingCompletionUrl(intent) {
  const params = intentParams(intent);
  params.set("resume", "subscription");
  return `/setari?tab=billing&${params}`;
}

/** Înapoi la abonamentul ales, unde furnizorul confirmă printr-un nou clic. */
export function subscriptionResumeUrl(intent) {
  const params = intentParams(intent);
  params.set("resume", "1");
  return `/setari?tab=subscription&${params}`;
}

/** Intenția din adresa paginii „Date facturare” (?resume=subscription&plan=...), altfel null. */
export function billingResumeFromSearch(search) {
  const params = new URLSearchParams(search);
  if (params.get("resume") !== "subscription") return null;
  return purchaseIntent({ plan: params.get("plan"), period: params.get("period"), offerPriceCents: params.get("offer") });
}

/** Intenția din adresa paginii de abonament după revenire (?resume=1&plan=...), altfel null. */
export function subscriptionResumeFromSearch(search) {
  const params = new URLSearchParams(search);
  if (params.get("resume") !== "1") return null;
  return purchaseIntent({ plan: params.get("plan"), period: params.get("period"), offerPriceCents: params.get("offer") });
}

/**
 * Oferta văzută înainte de completarea datelor nu mai e disponibilă (sau are alt preț):
 * prețul nou se afișează explicit și se confirmă separat. null = nimic de confirmat.
 */
export function offerChangeNotice({ intent, planCode, period, offer, regularPriceCents }) {
  if (!intent?.offerPriceCents || intent.plan !== planCode || intent.period !== period) return null;
  if (offer && offer.priceCents === intent.offerPriceCents) return null;
  const lei = (cents) => `${Number.isInteger(cents / 100) ? cents / 100 : (cents / 100).toFixed(2).replace(".", ",")} lei`;
  const now = offer ? offer.priceCents : regularPriceCents;
  return {
    text: `Oferta de ${lei(intent.offerPriceCents)}/lună nu mai este disponibilă pentru contul tău. Prețul actual este ${lei(now)}/lună.`,
    confirmLabel: `Confirm noul preț: ${lei(now)}/lună`,
  };
}
