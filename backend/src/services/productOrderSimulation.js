// backend/src/services/productOrderSimulation.js
//
// „Încearcă produsul ca un client”: furnizorul alege variantele, completează personalizarea și află dacă
// produsul ar putea fi adăugat în coș și la ce preț. NU scrie nimic: nu creează coș, comenzi sau rezervări.
//
// Fără logică paralelă - aceleași reguli ca la adăugarea reală în coș / checkout:
//   - variantele, combinațiile și prețul final: lib/variantPricing.resolveVariantPricing (+ prețurile speciale
//     pe combinații, checkCombinationOverrides);
//   - personalizarea (câmpuri obligatorii, grupuri repetate, alegeri valide): storefrontCart.validateCustomization;
//   - disponibilitatea și stocul pe produs: services/cartAvailability (productIsPublicAvailable, getStockLimit);
//   - stocul pe variante (stockScope VARIANT): inventoryService.variantCartAllowance (doar citire).
// Configurația vine din editor (nesalvată încă); stocul pe variante și starea publicării, din produsul salvat.

import { checkCombinationOverrides, resolveVariantPricing, variantFields } from "../lib/variantPricing.js";
import { getStockLimit, productIsPublicAvailable } from "./cartAvailability.js";
import { validateCustomization } from "./storefront/storefrontCart.js";
import { variantCartAllowance } from "./inventory/inventoryService.js";

const fieldsOf = (schema) => (Array.isArray(schema) ? schema : Array.isArray(schema?.fields) ? schema.fields : []);
const upper = (v, d) => String(v || d).trim().toUpperCase();
const orderModeOf = (p) => {
  const m = upper(p?.orderMode, "READY_TO_BUY");
  return m === "DIRECT" ? "READY_TO_BUY" : m === "CUSTOMIZABLE" ? "OPTIONS" : m;
};

// câmpurile din editor care descriu configurația (restul vine din produsul salvat)
export const SIMULATION_DRAFT_FIELDS = Object.freeze([
  "orderMode",
  "availability",
  "readyQty",
  "leadTimeDays",
  "nextShipDate",
  "optionsSchema",
  "customSchema",
  "repeatedGroups",
]);

/** Formularul editorului -> câmpurile produsului folosite de regulile coșului. */
export function draftProductFields(draft = {}) {
  const out = {};
  for (const key of SIMULATION_DRAFT_FIELDS) if (draft[key] !== undefined) out[key] = draft[key];
  if (draft.price !== undefined && draft.price !== "") {
    const n = Number(String(draft.price).replace(",", "."));
    out.priceCents = Number.isFinite(n) ? Math.round(n * 100) : 0;
  } else if (draft.priceCents !== undefined) out.priceCents = Number(draft.priceCents) || 0;
  if (out.readyQty === "") out.readyQty = null;
  if (out.readyQty != null) out.readyQty = Number(out.readyQty);
  out.orderMode = orderModeOf({ orderMode: out.orderMode });
  if (out.orderMode !== "OPTIONS") {
    // ca la salvare (buildProductPayload): variantele / personalizarea există doar în modul OPTIONS
    out.optionsSchema = [];
    out.customSchema = [];
    out.repeatedGroups = [];
  }
  return out;
}

/** Probleme de configurare care împiedică un client să comande (le corectează furnizorul). */
function configurationIssues(product) {
  const issues = [];
  const usable = new Set(variantFields(product).map((f) => f.key));
  for (const field of fieldsOf(product.optionsSchema)) {
    const key = String(field?.key || "").trim();
    if (!key) {
      issues.push({ scope: "configuration", target: "options", key: "", message: "O variantă nu are nume. Completează denumirea sau șterge varianta." });
      continue;
    }
    if (!usable.has(key)) {
      issues.push({
        scope: "configuration",
        target: "options",
        key,
        message:
          field?.required !== false
            ? `Varianta „${field.label || key}” este obligatorie, dar nu are nicio valoare disponibilă: clientul nu o poate alege. Adaugă valori sau fă-o opțională.`
            : `Varianta „${field.label || key}” nu are nicio valoare disponibilă și nu va apărea clientului.`,
      });
    }
  }
  const combos = checkCombinationOverrides(product);
  for (const problem of combos.errors || []) {
    issues.push({ scope: "configuration", target: "options", key: "", message: problem.message || String(problem) });
  }
  for (const field of fieldsOf(product.customSchema)) {
    if (String(field?.type || "").toLowerCase() === "select" && field?.required && !(Array.isArray(field.options) && field.options.length)) {
      issues.push({
        scope: "configuration",
        target: "custom",
        key: String(field.key || ""),
        message: `Câmpul de personalizare „${field.label || field.key}” e o listă obligatorie fără opțiuni: clientul nu îl poate completa.`,
      });
    }
  }
  for (const group of Array.isArray(product.repeatedGroups) ? product.repeatedGroups : []) {
    const min = Number.parseInt(group?.minItems, 10) || 0;
    const max = Number.parseInt(group?.maxItems, 10) || 0;
    if (max && min > max) {
      issues.push({ scope: "configuration", target: "repeated", key: String(group.key || group.id || ""), message: `Grupul „${group.itemLabel || group.label || "repetat"}” cere minimum ${min}, dar permite maximum ${max}.` });
    }
  }
  return issues;
}

/**
 * @param {Object} args
 * @param {Object} args.saved    produsul salvat (sau {} pentru un produs nou)
 * @param {Object} args.draft    formularul editorului (configurația curentă, nesalvată)
 * @param {Object} args.choice   { selectedOptions, customAnswers, repeatedGroupAnswers, qty }
 * @param {Object} [args.db]     doar pentru stocul pe variante (citire)
 */
export async function simulateProductOrder({ saved = {}, draft = {}, choice = {}, db = null }) {
  const product = { ...saved, ...draftProductFields(draft) };
  const mode = orderModeOf(product);
  const qty = Math.max(1, Math.min(99, Number.parseInt(choice.qty, 10) || 1));
  const issues = configurationIssues(product);
  const notes = [];

  if (mode === "QUOTE_ONLY") {
    return {
      ok: true,
      canAddToCart: false,
      mode,
      quoteOnly: true,
      issues,
      notes: ["Produsul cu cerere de ofertă nu se adaugă în coș: clientul trimite o cerere, iar tu răspunzi cu o ofertă."],
    };
  }

  // 1. variante + preț (regula coșului)
  const pricing = resolveVariantPricing(product, choice.selectedOptions || {}, { repeatedGroupAnswers: choice.repeatedGroupAnswers || {}, qty });
  for (const e of pricing.errors) issues.push({ scope: "client", target: "options", key: e.key, message: e.message });
  if (!(pricing.unitPriceCents > 0)) issues.push({ scope: "configuration", target: "price", key: "price", message: "Prețul final este 0: completează prețul produsului." });

  // 2. personalizarea (aceeași validare ca la coș)
  const custom = validateCustomization(product, choice.customAnswers || {}, choice.repeatedGroupAnswers || {});
  if (!custom.ok) {
    const list = custom.errors || (custom.message ? [custom.message] : []);
    for (const message of list) issues.push({ scope: "client", target: "custom", key: "", message });
  }

  // 3. disponibilitatea produsului (fără condiția de publicare - raportată separat)
  const availability = upper(product.availability, "READY");
  const availableIfPublished = productIsPublicAvailable({ ...product, isActive: true, isHidden: false, moderationStatus: "APPROVED" });
  if (!availableIfPublished) {
    issues.push({
      scope: "configuration",
      target: "stock",
      key: "availability",
      message: availability === "SOLD_OUT" ? "Produsul este marcat „Stoc epuizat”." : "Stocul este 0: clientul nu poate cumpăra produsul.",
    });
  }
  const limit = getStockLimit(product);
  if (availableIfPublished && limit !== null && qty > limit) {
    issues.push({ scope: "client", target: "stock", key: "qty", message: `Sunt disponibile doar ${limit} bucăți; clientul nu poate comanda ${qty}.` });
  }

  // 4. stocul pe variante: doar pentru produsul salvat (variantele de stoc există pe server)
  let variantStock = null;
  if (product.stockScope === "VARIANT") {
    if (db && saved?.id && pricing.ok) {
      const allowance = await variantCartAllowance(db, product, pricing.selectedOptions, []);
      variantStock = allowance;
      if (!allowance.ok) {
        issues.push({
          scope: "client",
          target: "options",
          key: "",
          message: allowance.error === "product_sold_out" ? "Combinația aleasă este epuizată." : "Combinația aleasă nu are stoc configurat: clientul nu o poate cumpăra.",
        });
      } else if (allowance.limit !== null && qty > allowance.limit) {
        issues.push({ scope: "client", target: "options", key: "qty", message: `Din combinația aleasă mai sunt ${allowance.limit} bucăți.` });
      }
    } else if (!saved?.id) {
      notes.push("Stocul pe variante se verifică după prima salvare a produsului.");
    }
  }

  // starea publicării: informativ (nu ține de configurație)
  const published = saved?.id
    ? productIsPublicAvailable({ ...saved, availability: "MADE_TO_ORDER", orderMode: "OPTIONS" })
    : false;
  if (!published) notes.push("Produsul nu este încă public: clienții îl vor putea comanda după publicare și aprobare.");

  const blocking = issues.filter((i) => i.scope === "configuration" || i.scope === "client");
  return {
    ok: true,
    canAddToCart: blocking.length === 0,
    mode,
    quoteOnly: false,
    qty,
    price: {
      basePriceCents: pricing.basePriceCents,
      variantDeltaCents: pricing.variantDeltaCents,
      combinationOverrideCents: pricing.combinationOverrideCents,
      pricingSource: pricing.pricingSource,
      unitPriceCents: pricing.unitPriceCents,
      lineTotalCents: pricing.unitPriceCents * qty,
    },
    selection: pricing.options.map((o) => ({ label: o.label, value: o.valueLabel })),
    personalization: custom.display || [],
    variantStock: variantStock ? { ok: variantStock.ok, limit: variantStock.limit ?? null } : null,
    issues,
    notes,
  };
}
