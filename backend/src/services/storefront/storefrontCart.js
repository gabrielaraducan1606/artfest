// backend/src/services/storefront/storefrontCart.js
//
// Coșul unui magazin independent (domeniul propriu): VALIDAREA, pe server, a liniilor păstrate în browserul
// clientului. Nu scrie nimic: nu rezervă stoc, nu creează comenzi, nu salvează coșul.
//
// De ce în browser: pe domeniul propriu clienții nu au (încă) cont, iar coșul marketplace (CartItem) e legat
// de un utilizator Artfest și de canalul MARKETPLACE. Browserul izolează oricum domeniile între ele (origine
// diferită), iar cheia de stocare include magazinul. Sursa de adevăr rămâne serverul: la fiecare afișare a
// coșului liniile trec prin funcția de aici, iar viitorul checkout o va apela din nou (fără prețuri din
// browser).
//
// Reutilizează EXACT regulile marketplace-ului:
//   - produsul: al ACESTUI magazin, activ, neascuns, aprobat (storefrontCatalog.storefrontProductWhere);
//   - disponibilitatea și stocul pe produs: services/cartAvailability.js (aceleași ca /cart/add);
//   - stocul pe variante: inventoryService.variantCartAllowance (aceeași regulă ca rezervarea la checkout);
//   - variantele și prețul variantei: lib/variantPricing.resolveVariantPricing;
//   - cheia configurației: lib/configurationKey (aceeași ca în coșul marketplace și în comenzi);
//   - reducerea: regula canalului OWN_STORE (storefrontPricing), procentul aplicat pe prețul variantei.
// Personalizarea nu schimbă prețul (nicio regulă existentă nu o face); câmpurile obligatorii se verifică aici.

import { prisma as defaultPrisma } from "../../db.js";
import { buildConfigurationKey, normalizeCartData } from "../../lib/configurationKey.js";
import { resolveVariantPricing } from "../../lib/variantPricing.js";
import { getStockLimit, productIsPublicAvailable } from "../cartAvailability.js";
import { variantCartAllowance } from "../inventory/inventoryService.js";
import { storefrontProductWhere } from "./storefrontCatalog.js";
import { PRICING_PRODUCT_FIELDS, ownStorePromotions, ownStoreUnitPricing } from "./storefrontPricing.js";

export const MAX_STOREFRONT_CART_LINES = 100;
export const MAX_LINE_QTY = 99; // ca în coșul marketplace
const MAX_TEXT = 2000;
const MAX_PHOTOS = 50; // ca la personalizarea din marketplace
const MAX_URL = 2048;

export class StorefrontCartError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const CART_PRODUCT_SELECT = {
  ...PRICING_PRODUCT_FIELDS,
  title: true,
  images: true,
  availability: true,
  readyQty: true,
  stockScope: true,
  variantPoolQty: true,
  optionsSchema: true,
  customSchema: true,
  repeatedGroups: true,
  leadTimeDays: true,
  isActive: true,
  isHidden: true,
  moderationStatus: true,
};

const plain = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const fieldsOf = (schema) => (Array.isArray(schema) ? schema : Array.isArray(schema?.fields) ? schema.fields : []);
const str = (v) => (typeof v === "string" ? v.trim() : "");
const pieces = (n) => `${n} ${n === 1 ? "bucată" : "bucăți"}`;
const lei = (cents) => `${(cents / 100).toFixed(2).replace(".", ",")} lei`;

export const isQuoteOnly = (product) => String(product?.orderMode || "").toUpperCase() === "QUOTE_ONLY";

function repeatedKeys(product) {
  const keys = new Set();
  for (const group of Array.isArray(product?.repeatedGroups) ? product.repeatedGroups : []) {
    for (const f of Array.isArray(group?.fields) ? group.fields : []) if (f?.key) keys.add(String(f.key));
  }
  return keys;
}

const isPhotoField = (field) => ["image", "photo", "file"].includes(String(field?.type || "").toLowerCase());

function photoList(value) {
  const list = Array.isArray(value) ? value : [value];
  return list.filter((u) => typeof u === "string" && u.length <= MAX_URL && /^https?:\/\//i.test(u.trim())).map((u) => u.trim());
}

/** O valoare de personalizare curățată (null = goală / invalidă). */
function cleanAnswer(field, value) {
  if (isPhotoField(field)) {
    const photos = photoList(value);
    if (!photos.length) return null;
    if (photos.length > MAX_PHOTOS) return { error: `Poți atașa cel mult ${MAX_PHOTOS} fotografii la „${field.label || field.key}”.` };
    return { value: photos.length === 1 ? photos[0] : photos };
  }
  const text = typeof value === "number" ? String(value) : str(value);
  if (!text) return null;
  if (text.length > MAX_TEXT) return { error: `Textul pentru „${field.label || field.key}” este prea lung.` };
  if (String(field?.type || "").toLowerCase() === "select") {
    const options = (Array.isArray(field.options) ? field.options : []).map((o) => str(typeof o === "object" ? o?.value ?? o?.label : o));
    if (options.length && !options.includes(text)) return { error: `Alegerea pentru „${field.label || field.key}” nu mai este disponibilă.` };
  }
  return { value: text };
}

/**
 * Personalizarea liniei: doar câmpurile configurate de furnizor (restul se ignoră), cele obligatorii completate,
 * grupurile repetate între minItems și maxItems. Nu schimbă prețul.
 * @returns {{ ok, message, customAnswers, repeatedGroupAnswers, display: [{label, value}] }}
 */
export function validateCustomization(product, rawCustom = {}, rawRepeated = {}) {
  const errors = [];
  const display = [];
  const repeated = repeatedKeys(product);
  const custom = plain(rawCustom);
  const customAnswers = {};
  // ca în marketplace (countCustomizationPhotos): câmpul cu cele mai multe fotografii, câmpurile nu se adună
  let photoCount = 0;

  for (const field of fieldsOf(product?.customSchema)) {
    const key = str(field?.key);
    if (!key || repeated.has(key)) continue;
    const cleaned = cleanAnswer(field, custom[key]);
    if (cleaned?.error) errors.push(cleaned.error);
    else if (cleaned) {
      customAnswers[key] = cleaned.value;
      if (isPhotoField(field)) photoCount = Math.max(photoCount, photoList(cleaned.value).length);
      display.push({ label: field.label || key, value: isPhotoField(field) ? `${photoList(cleaned.value).length} fotografii` : cleaned.value, photos: isPhotoField(field) ? photoList(cleaned.value) : undefined });
    } else if (field.required) errors.push(`Completează „${field.label || key}”.`);
  }

  const answers = plain(rawRepeated);
  const repeatedGroupAnswers = {};
  const customByKey = new Map(fieldsOf(product?.customSchema).map((f) => [str(f?.key), f]));
  for (const group of Array.isArray(product?.repeatedGroups) ? product.repeatedGroups : []) {
    const groupKey = str(group?.key || group?.id);
    if (!groupKey) continue;
    const members = Array.isArray(answers[groupKey]) ? answers[groupKey] : [];
    const min = Math.max(group.required === false ? 0 : 1, Number.parseInt(group.minItems, 10) || 0);
    const max = Math.max(min, Number.parseInt(group.maxItems, 10) || 20);
    const itemLabel = group.itemLabel || "Element";
    if (members.length < min) errors.push(`Adaugă cel puțin ${min} × „${itemLabel}”.`);
    if (members.length > max) errors.push(`Poți adăuga cel mult ${max} × „${itemLabel}”.`);
    const clean = [];
    members.slice(0, max).forEach((member, index) => {
      const row = plain(member);
      const out = {};
      for (const f of Array.isArray(group.fields) ? group.fields : []) {
        const key = str(f?.key);
        if (!key) continue;
        // variantele din grup sunt validate de resolveVariantPricing; aici doar câmpurile de text / foto
        if (f.source === "option") {
          if (str(row[key])) out[key] = str(row[key]);
          continue;
        }
        const field = { ...(customByKey.get(key) || {}), ...f };
        const cleaned = cleanAnswer(field, row[key]);
        if (cleaned?.error) errors.push(cleaned.error);
        else if (cleaned) out[key] = cleaned.value;
        else if (field.required) errors.push(`Completează „${field.label || key}” (${itemLabel} ${index + 1}).`);
      }
      clean.push(out);
      const summary = Object.entries(out).map(([k, v]) => (Array.isArray(v) ? `${v.length} fotografii` : String(v))).join(", ");
      if (summary) display.push({ label: `${itemLabel} ${index + 1}`, value: summary });
    });
    if (clean.length) repeatedGroupAnswers[groupKey] = clean;
  }

  return { ok: errors.length === 0, message: errors[0] || null, errors, customAnswers, repeatedGroupAnswers, display, photoCount };
}

/** Liniile primite din browser -> formă sigură (fără validarea produsului). */
export function normalizeCartLines(rawLines) {
  if (!Array.isArray(rawLines)) throw new StorefrontCartError(400, "invalid_cart", "Coșul nu este valid.");
  if (rawLines.length > MAX_STOREFRONT_CART_LINES) {
    throw new StorefrontCartError(400, "cart_too_large", `Coșul poate avea cel mult ${MAX_STOREFRONT_CART_LINES} produse diferite.`);
  }
  return rawLines.map((raw) => {
    const line = plain(raw);
    const requested = Number.parseInt(line.qty, 10);
    const seen = Number(line.seenUnitPriceCents);
    return {
      productId: str(String(line.productId ?? "")).slice(0, 100),
      requestedQty: Number.isFinite(requested) ? requested : 1,
      qty: Math.min(MAX_LINE_QTY, Math.max(1, Number.isFinite(requested) ? requested : 1)),
      selectedOptions: normalizeCartData(line.selectedOptions),
      customAnswers: normalizeCartData(line.customAnswers),
      repeatedGroupAnswers: normalizeCartData(line.repeatedGroupAnswers),
      seenUnitPriceCents: Number.isInteger(seen) && seen >= 0 ? seen : null,
      // cheia liniei din browser, întoarsă neschimbată (potrivirea răspunsului cu coșul local)
      clientKey: typeof line.clientKey === "string" ? line.clientKey.slice(0, 4000) : null,
    };
  });
}

const firstImage = (p) => (Array.isArray(p.images) ? p.images.find((x) => typeof x === "string" && x) || null : null);

/**
 * Validează coșul unui magazin. `service` = magazinul deja autorizat de rută (domeniul public sau previzualizarea
 * proprietarului). Liniile identice (aceeași configurație) se unesc.
 *
 * @returns {{
 *   lines: Array<{ key, productId, status: "ok"|"adjusted"|"unavailable"|"invalid", qty, maxQty, messages: string[], ... }>,
 *   summary: { itemsCount, subtotalCents, discountCents, totalCents, currency },
 *   ready: boolean   // toate liniile valabile și fără schimbări de comunicat (condiția viitorului checkout)
 * }}
 */
export async function validateStorefrontCart({ service, lines: rawLines, db = defaultPrisma, now = new Date(), loadCandidates } = {}) {
  const input = normalizeCartLines(rawLines);
  const ids = [...new Set(input.map((l) => l.productId).filter(Boolean))];
  const products = ids.length
    ? await db.product.findMany({ where: { ...storefrontProductWhere(service.id), id: { in: ids } }, select: CART_PRODUCT_SELECT })
    : [];
  // dublă verificare: doar produsele ACESTUI magazin
  const byId = new Map(products.filter((p) => String(p.serviceId) === String(service.id)).map((p) => [p.id, p]));
  const promotions = await ownStorePromotions([...byId.values()], { db, now, ...(loadCandidates ? { loadCandidates } : {}) });

  // aceeași configurație de două ori -> o singură linie (cantitățile adunate)
  const merged = new Map();
  for (const line of input) {
    const key = `${line.productId}::${buildConfigurationKey(line.selectedOptions, line.customAnswers, line.repeatedGroupAnswers)}`;
    const prev = merged.get(key);
    if (prev) {
      prev.requestedQty += line.requestedQty;
      prev.qty = Math.min(MAX_LINE_QTY, prev.qty + line.qty);
      if (line.clientKey) prev.clientKeys.push(line.clientKey);
    } else merged.set(key, { ...line, key, clientKeys: line.clientKey ? [line.clientKey] : [] });
  }

  const result = [];
  const usedByProduct = new Map(); // stoc pe produs deja ocupat de liniile anterioare
  const variantLines = new Map(); // productId -> [{ selectedOptions, qty }] deja acceptate (stoc pe variante)

  for (const line of merged.values()) {
    const product = byId.get(line.productId);
    const base = { key: line.key, clientKeys: line.clientKeys, productId: line.productId, requestedQty: line.requestedQty, selectedOptions: line.selectedOptions, customAnswers: line.customAnswers, repeatedGroupAnswers: line.repeatedGroupAnswers };

    if (!product) {
      result.push({ ...base, status: "unavailable", reason: "not_available", qty: 0, maxQty: 0, messages: ["Produsul nu mai este disponibil în acest magazin."], product: null });
      continue;
    }
    const view = { id: product.id, title: product.title, image: firstImage(product), availability: product.availability, leadTimeDays: product.leadTimeDays ?? null, currency: product.currency || "RON" };

    if (isQuoteOnly(product)) {
      result.push({ ...base, status: "unavailable", reason: "quote_only", qty: 0, maxQty: 0, messages: ["Acest produs se realizează pe bază de ofertă și nu poate fi comandat din coș."], product: view });
      continue;
    }
    if (!productIsPublicAvailable(product)) {
      const soldOut = String(product.availability || "").toUpperCase() === "SOLD_OUT" || (product.readyQty != null && Number(product.readyQty) <= 0);
      result.push({ ...base, status: "unavailable", reason: soldOut ? "sold_out" : "unavailable", qty: 0, maxQty: 0, messages: [soldOut ? "Produsul este epuizat." : "Produsul nu mai este disponibil."], product: view });
      continue;
    }

    const variant = resolveVariantPricing(product, line.selectedOptions, { repeatedGroupAnswers: line.repeatedGroupAnswers });
    const custom = validateCustomization(product, line.customAnswers, line.repeatedGroupAnswers);
    const options = variant.options.map((o) => ({ label: o.label, value: o.valueLabel }));
    if (!variant.ok || !custom.ok) {
      result.push({
        ...base,
        status: "invalid",
        reason: variant.ok ? "invalid_customization" : "invalid_variant",
        qty: 0,
        maxQty: 0,
        messages: [variant.ok ? custom.message : `Varianta aleasă nu mai este disponibilă: ${variant.message}`],
        product: view,
        options,
        customization: custom.display,
        // varianta e validă: prețul ei (pagina de produs îl afișează înainte de completarea personalizării)
        ...(variant.ok ? ownStoreUnitPricing(product, variant.unitPriceCents, promotions.get(product.id)) : {}),
      });
      continue;
    }

    // stocul (comun cu marketplace-ul): pe variantă sau pe produs; adăugarea în coș NU îl scade
    let maxQty = MAX_LINE_QTY;
    if (product.stockScope === "VARIANT") {
      const allowance = await variantCartAllowance(db, product, variant.selectedOptions, variantLines.get(product.id) || []);
      if (!allowance.ok) {
        result.push({
          ...base,
          status: "unavailable",
          reason: allowance.error === "product_sold_out" ? "sold_out" : "variant_unavailable",
          qty: 0,
          maxQty: 0,
          messages: [allowance.error === "product_sold_out" ? "Varianta aleasă este epuizată." : "Varianta aleasă nu mai este disponibilă."],
          product: view,
          options,
          customization: custom.display,
        });
        continue;
      }
      if (allowance.limit !== null) maxQty = Math.min(maxQty, Math.max(0, allowance.limit - allowance.otherQty));
    } else {
      const limit = getStockLimit(product);
      if (limit !== null) maxQty = Math.min(maxQty, Math.max(0, limit - (usedByProduct.get(product.id) || 0)));
    }

    const messages = [];
    if (maxQty <= 0) {
      result.push({ ...base, status: "unavailable", reason: "sold_out", qty: 0, maxQty: 0, messages: ["Nu mai există stoc disponibil pentru această configurație."], product: view, options, customization: custom.display });
      continue;
    }
    let qty = line.qty;
    let status = "ok";
    if (line.requestedQty > MAX_LINE_QTY && maxQty >= MAX_LINE_QTY) {
      status = "adjusted";
      messages.push(`Poți comanda cel mult ${MAX_LINE_QTY} bucăți dintr-un produs.`);
    }
    if (qty > maxQty) {
      qty = maxQty;
      status = "adjusted";
      messages.push(`Mai sunt disponibile doar ${pieces(maxQty)}; cantitatea a fost redusă.`);
    }
    usedByProduct.set(product.id, (usedByProduct.get(product.id) || 0) + qty);
    if (!variantLines.has(product.id)) variantLines.set(product.id, []);
    variantLines.get(product.id).push({ selectedOptions: variant.selectedOptions, qty });

    const price = ownStoreUnitPricing(product, variant.unitPriceCents, promotions.get(product.id));
    let priceChanged = null;
    if (line.seenUnitPriceCents !== null && line.seenUnitPriceCents !== price.unitPriceCents) {
      priceChanged = { fromCents: line.seenUnitPriceCents, toCents: price.unitPriceCents };
      status = "adjusted";
      messages.push(`Prețul s-a modificat de la ${lei(line.seenUnitPriceCents)} la ${lei(price.unitPriceCents)}.`);
    }

    result.push({
      ...base,
      selectedOptions: variant.selectedOptions,
      customAnswers: custom.customAnswers,
      repeatedGroupAnswers: custom.repeatedGroupAnswers,
      status,
      qty,
      maxQty,
      messages,
      priceChanged,
      product: view,
      options,
      customization: custom.display,
      // verificarea „fotografii față de bucăți” (aceeași notă ca în coșul marketplace)
      photoCount: custom.photoCount,
      ...price,
      lineTotalCents: price.unitPriceCents * qty,
    });
  }

  const sellable = result.filter((l) => l.status === "ok" || l.status === "adjusted");
  const totalCents = sellable.reduce((s, l) => s + l.lineTotalCents, 0);
  const subtotalCents = sellable.reduce((s, l) => s + (l.originalUnitPriceCents ?? l.unitPriceCents) * l.qty, 0);
  return {
    lines: result,
    summary: {
      itemsCount: sellable.reduce((s, l) => s + l.qty, 0),
      subtotalCents,
      discountCents: subtotalCents - totalCents,
      totalCents,
      currency: "RON",
    },
    ready: result.length > 0 && result.every((l) => l.status === "ok"),
  };
}
