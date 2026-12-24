// src/utils/productOrderTrial.js
//
// „Încearcă produsul ca un client” (din „Vezi cum vede clientul”): părțile fără interfață.
//   - câmpurile pe care clientul le alege / completează, din configurația CURENTĂ a editorului;
//   - prețul afișat instant = aceeași funcție ca în coș (resolveVariantPricing, importată nemodificată);
//   - verificarea completă (personalizare, stoc, stoc pe variante) o face serverul:
//     POST /api/vendors/products/order-simulation - doar citire, fără coș sau comenzi;
//   - fiecare problemă duce la câmpul de corectat (aceleași ținte ca verificarea de publicare).

import { resolveVariantPricing, variantFields } from "../../../backend/src/lib/variantPricing.js";
import { publishTarget } from "./productPublishCheck.js";

const fieldsOf = (schema) => (Array.isArray(schema) ? schema : Array.isArray(schema?.fields) ? schema.fields : []);

export const TRIAL_PHOTO_PLACEHOLDER = "https://simulare.artfest.invalid/fotografie-client.jpg";

export function trialOrderMode(form = {}) {
  const m = String(form.orderMode || "READY_TO_BUY").toUpperCase();
  return m === "DIRECT" ? "READY_TO_BUY" : m === "CUSTOMIZABLE" ? "OPTIONS" : m;
}

/** Configurația din editor, în forma citită de regulile coșului. */
export function trialProduct(form = {}) {
  const options = trialOrderMode(form) === "OPTIONS";
  const price = Number(String(form.price ?? "").replace(",", "."));
  return {
    priceCents: Number.isFinite(price) ? Math.round(price * 100) : 0,
    optionsSchema: options ? fieldsOf(form.optionsSchema) : [],
    customSchema: options ? fieldsOf(form.customSchema) : [],
    repeatedGroups: options && Array.isArray(form.repeatedGroups) ? form.repeatedGroups : [],
  };
}

/** Ce alege / completează clientul: variante (fără cele din grupuri), personalizare, grupuri repetate. */
export function trialFields(form = {}) {
  const product = trialProduct(form);
  const variants = variantFields(product);
  const repeatedKeys = new Set();
  for (const g of product.repeatedGroups) for (const f of Array.isArray(g?.fields) ? g.fields : []) if (f?.key) repeatedKeys.add(String(f.key));
  const custom = product.customSchema.filter((f) => f?.key && !repeatedKeys.has(String(f.key)));
  const customByKey = new Map(product.customSchema.map((f) => [String(f?.key || ""), f]));
  const variantByKey = new Map(variants.map((v) => [v.key, v]));
  const groups = product.repeatedGroups
    .map((g) => {
      const key = String(g?.key || g?.id || "");
      if (!key) return null;
      const min = Math.max(g.required === false ? 0 : 1, Number.parseInt(g.minItems, 10) || 0);
      const max = Math.max(min, Number.parseInt(g.maxItems, 10) || 20);
      return {
        key,
        label: g.itemLabel || g.label || "Element",
        min,
        max,
        fields: (Array.isArray(g.fields) ? g.fields : [])
          .filter((f) => f?.key)
          .map((f) => ({ ...(customByKey.get(String(f.key)) || {}), ...f, variant: variantByKey.get(String(f.key)) || null })),
      };
    })
    .filter(Boolean);
  return { variants: variants.filter((v) => !v.repeated), custom, groups };
}

export const isPhotoField = (field) => ["image", "photo", "file"].includes(String(field?.type || "").toLowerCase());

/** Prețul instant (aceeași regulă ca în coș); verificarea completă rămâne pe server. */
export function trialPrice(form, choice = {}) {
  const qty = Math.max(1, Number.parseInt(choice.qty, 10) || 1);
  return resolveVariantPricing(trialProduct(form), choice.selectedOptions || {}, { repeatedGroupAnswers: choice.repeatedGroupAnswers || {}, qty });
}

/** Corpul cererii de simulare: doar configurația (nu se trimite tot formularul). */
export function trialRequestBody(form = {}, choice = {}, productId = null) {
  return {
    productId: productId || undefined,
    draft: {
      orderMode: form.orderMode,
      price: form.price,
      availability: form.availability,
      readyQty: form.readyQty,
      leadTimeDays: form.leadTimeDays,
      nextShipDate: form.nextShipDate,
      optionsSchema: form.optionsSchema,
      customSchema: form.customSchema,
      repeatedGroups: form.repeatedGroups,
    },
    choice: {
      selectedOptions: choice.selectedOptions || {},
      customAnswers: choice.customAnswers || {},
      repeatedGroupAnswers: choice.repeatedGroupAnswers || {},
      qty: Math.max(1, Number.parseInt(choice.qty, 10) || 1),
    },
  };
}

/** Problema din simulare -> câmpul de corectat în editor. */
export function trialIssueTarget(issue = {}) {
  const key = String(issue.key || "");
  switch (issue.target) {
    case "options":
      return publishTarget("options", key && !key.includes(".") && key !== "qty" ? [`option-values-${key}`] : []);
    case "custom":
      return publishTarget("custom");
    case "repeated":
      return publishTarget("repeated");
    case "price":
      return publishTarget("price");
    case "stock":
      return publishTarget("stock");
    default:
      return publishTarget("mode");
  }
}

export const formatLei = (cents) => `${(Number(cents || 0) / 100).toFixed(2).replace(".", ",")} lei`;
