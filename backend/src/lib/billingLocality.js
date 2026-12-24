// backend/src/lib/billingLocality.js
//
// Județul și localitatea din „Date facturare” (VendorBilling.county / city). Opționale la salvare;
// obligatorii doar înainte de o achiziție nouă de abonament plătit (SmartBill / e-Factura le cer separat
// de adresă). Pentru București localitatea este sectorul. Regula e folosită de ruta din Setări și de
// verificarea dinaintea plății; nu se deduc niciodată din adresa text.

import { RO_COUNTIES } from "../constants/roCounties.js";

export const BUCHAREST = "București";
export const BUCHAREST_SECTORS = Object.freeze(["1", "2", "3", "4", "5", "6"].map((n) => `Sector ${n}`));
export const CITY_MAX = 120;

const COUNTY_NAMES = new Set(RO_COUNTIES.map((c) => c.name));
const text = (value) => String(value ?? "").trim();

/**
 * Validează județul / localitatea trimise din formular. Gol = necompletat (null), fără erori.
 * Întoarce { value: { county, city }, errors: { county?, city? } }.
 */
export function normalizeBillingLocality({ county, city } = {}) {
  const value = { county: text(county) || null, city: text(city) || null };
  const errors = {};
  if (value.county && !COUNTY_NAMES.has(value.county)) errors.county = "Alege județul din listă.";
  if (value.city && (value.city.length < 2 || value.city.length > CITY_MAX)) {
    errors.city = `Localitatea trebuie să aibă între 2 și ${CITY_MAX} de caractere.`;
  }
  if (value.county === BUCHAREST && value.city && !BUCHAREST_SECTORS.includes(value.city)) {
    errors.city = "Pentru București alege sectorul.";
  }
  return { value, errors };
}
