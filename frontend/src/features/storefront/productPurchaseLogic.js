// src/features/storefront/productPurchaseLogic.js
//
// Pagina de produs a magazinului independent: ce opțiuni are clientul de ales (pur, testabil cu node --test).
// Variantele vin din aceeași funcție ca în marketplace (backend/src/lib/variantPricing.js -> variantFields), stocul
// pe variante din aceeași cheie de combinație (backend/src/lib/stockVariants.js). Prețul și disponibilitatea
// finală le dă serverul (product.purchase + POST .../cart); aici doar ghidăm completarea.

import { variantFields } from "../../../../backend/src/lib/variantPricing.js";
import { stockVariantSelection } from "../../../../backend/src/lib/stockVariants.js";

const plain = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const fieldsOf = (schema) => (Array.isArray(schema) ? schema : Array.isArray(schema?.fields) ? schema.fields : []);
const filled = (v) => (Array.isArray(v) ? v.length > 0 : String(v ?? "").trim() !== "");

export const isPhotoField = (field) => ["image", "photo", "file"].includes(String(field?.type || "").toLowerCase());

/** Câmpurile de completat: variante (în afara grupurilor), personalizare, grupuri repetate („pentru fiecare”). */
export function purchaseFields(product) {
  const variants = variantFields(product);
  const variantByKey = new Map(variants.map((f) => [f.key, f]));
  const groups = (Array.isArray(product?.repeatedGroups) ? product.repeatedGroups : [])
    .map((group) => {
      const key = String(group?.key || group?.id || "").trim();
      if (!key) return null;
      const min = Math.max(group.required === false ? 0 : 1, Number.parseInt(group.minItems, 10) || 0);
      const max = Math.max(min, Number.parseInt(group.maxItems, 10) || 20);
      const customByKey = new Map(fieldsOf(product?.customSchema).map((f) => [String(f?.key || ""), f]));
      const fields = (Array.isArray(group.fields) ? group.fields : [])
        .map((f) => {
          const fieldKey = String(f?.key || "").trim();
          if (!fieldKey) return null;
          const variant = variantByKey.get(fieldKey);
          if (variant) return { ...variant, kind: "variant" };
          const custom = { ...(customByKey.get(fieldKey) || {}), ...f };
          return { key: fieldKey, label: custom.label || fieldKey, type: custom.type || "text", required: Boolean(custom.required), options: custom.options, kind: "custom" };
        })
        .filter(Boolean);
      return { key, label: group.label || "", itemLabel: group.itemLabel || "Element", min, max, fields };
    })
    .filter(Boolean);
  const inGroups = new Set(groups.flatMap((g) => g.fields.map((f) => f.key)));
  const custom = fieldsOf(product?.customSchema)
    .filter((f) => f?.key && !inGroups.has(String(f.key)))
    .map((f) => ({ key: String(f.key), label: f.label || String(f.key), type: f.type || "text", required: Boolean(f.required), description: f.description || "", placeholder: f.placeholder || "", maxLength: f.maxLength || null, options: f.options }));
  return { variants: variants.filter((f) => !f.repeated), custom, groups };
}

/** Membrii inițiali ai grupurilor (minimul cerut). */
export function initialGroupAnswers(fields) {
  const out = {};
  for (const g of fields.groups) out[g.key] = Array.from({ length: g.min }, () => ({}));
  return out;
}

/** Ce lipsește ca produsul să poată fi adăugat: [{ key, message }] (aceleași reguli ca serverul). */
export function missingSelections(fields, { selectedOptions = {}, customAnswers = {}, repeatedGroupAnswers = {} } = {}) {
  const errors = [];
  for (const f of fields.variants) if (f.required && !filled(selectedOptions[f.key])) errors.push({ key: `variant:${f.key}`, message: `Alege ${f.label}.` });
  for (const f of fields.custom) if (f.required && !filled(customAnswers[f.key])) errors.push({ key: `custom:${f.key}`, message: `Completează „${f.label}”.` });
  for (const g of fields.groups) {
    const members = Array.isArray(repeatedGroupAnswers[g.key]) ? repeatedGroupAnswers[g.key] : [];
    if (members.length < g.min) errors.push({ key: `group:${g.key}`, message: `Adaugă cel puțin ${g.min} × „${g.itemLabel}”.` });
    members.forEach((m, i) => {
      for (const f of g.fields) {
        if (f.required && !filled(plain(m)[f.key])) errors.push({ key: `group:${g.key}:${i}:${f.key}`, message: `Completează „${f.label}” (${g.itemLabel} ${i + 1}).` });
      }
    });
  }
  return errors;
}

/** Toate variantele obligatorii (în afara grupurilor) alese. */
export const variantsComplete = (fields, selectedOptions = {}) =>
  fields.variants.every((f) => !f.required || filled(selectedOptions[f.key]));

/**
 * Câte bucăți se pot adăuga pentru alegerea curentă (de la server): stoc pe produs sau, pentru stocul pe
 * variante, pe combinația aleasă (0 = indisponibilă; null = combinația încă nealeasă).
 */
export function maxQtyFor(product, selectedOptions = {}) {
  const purchase = product?.purchase;
  if (!purchase?.canAddToCart) return 0;
  if (!Array.isArray(purchase.variantStock)) return purchase.maxQty;
  const selection = stockVariantSelection(product, selectedOptions);
  if (!selection) return null;
  const entry = purchase.variantStock.find((v) => v.combinationKey === selection.combinationKey);
  return entry?.available ? entry.maxQty : 0;
}

/**
 * O valoare de variantă poate fi aleasă? Pentru stocul pe variante: există o combinație disponibilă compatibilă
 * cu restul alegerilor. Fără stoc pe variante: da.
 */
export function choiceAvailable(product, selectedOptions, fieldKey, value) {
  const stock = product?.purchase?.variantStock;
  if (!Array.isArray(stock)) return true;
  const wanted = { ...plain(selectedOptions), [fieldKey]: value };
  return stock.some((entry) => {
    if (!entry.available) return false;
    let combo;
    try {
      combo = JSON.parse(entry.combinationKey);
    } catch {
      return false;
    }
    if (!(fieldKey in combo)) return true; // nu e opțiune de stoc
    return Object.entries(combo).every(([k, v]) => !filled(wanted[k]) || wanted[k] === v);
  });
}

/** „De la X” / „X” din intervalul calculat pe server (cu reducerea domeniului propriu). */
export function priceRangeCents(product) {
  const r = product?.purchase?.priceRange;
  if (!r || !Number.isFinite(r.minCents) || !Number.isFinite(r.maxCents)) return null;
  return { min: r.minCents, max: r.maxCents, varies: r.minCents !== r.maxCents };
}
