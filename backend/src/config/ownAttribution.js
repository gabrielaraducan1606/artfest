// backend/src/config/ownAttribution.js
//
// Atribuirea clienților proprii ai unui magazin: un singur loc pentru durate și pornire.
//
// OPRITĂ implicit: cu ea oprită rămân regulile din documentele publicate (vendor_terms v2 §16.2,
// §23.7, §24.5; cookies v2 §11.2). Se pornește după actualizarea lor și după migrația
// 20261207150000_customer_vendor_attribution, odată cu OWN_ATTRIBUTION_ENABLED din frontend.

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

// versiunea regulilor de comision salvată pe comenzile plasate cu atribuirea nouă
export const OWN_ATTRIBUTION_RULES_VERSION = "2026-12-own";

const positive = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export function ownAttributionConfig(env = process.env) {
  return {
    enabled: env.OWN_ATTRIBUTION_ENABLED === "true",
    // cât rămâne clientul al magazinului după ultima vizită printr-o sursă proprie
    windowMs: positive(env.OWN_ATTRIBUTION_DAYS, 90) * DAY_MS,
    // cât ține „același parcurs de cumpărare” după un click pe publicitatea Artfest
    artfestJourneyMs: positive(env.ARTFEST_AD_JOURNEY_HOURS, 24) * HOUR_MS,
  };
}
