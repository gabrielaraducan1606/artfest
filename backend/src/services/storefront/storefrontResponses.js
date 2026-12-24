// backend/src/services/storefront/storefrontResponses.js
//
// Răspunsurile Storefront, comune rutei publice (domeniu, versiunea publicată) și previzualizării private
// (ciorna proprietarului). Primesc un context deja autorizat: { service, store, config, categories }.

import { prisma as defaultPrisma } from "../../db.js";
import { storefrontCheckoutFlags } from "../../config/storefrontCheckout.js";
import { getStorefrontProduct, listStorefrontProducts, loadStoreContent } from "./storefrontCatalog.js";
import { validateStorefrontCart } from "./storefrontCart.js";

/*
 * Plasarea comenzilor pe domeniul propriu (storefrontCheckout.js): regula din config/storefrontCheckout.js și
 * niciodată în previzualizare. Pagina de finalizare (sumar, transport, documente) e accesibilă oricum.
 */
export const CHECKOUT_UNAVAILABLE = Object.freeze({
  available: false,
  reason: "checkout_not_available",
  message: "Finalizarea comenzilor direct pe acest site nu este încă disponibilă.",
});

export function checkoutAvailability({ preview = false, env = process.env } = {}) {
  if (preview) return { available: false, reason: "preview", message: "În previzualizare poți testa checkout-ul, dar nu se plasează comenzi." };
  return storefrontCheckoutFlags(env).placeEnabled ? { available: true, reason: null, message: null } : CHECKOUT_UNAVAILABLE;
}

const QUERY_KEYS = ["categorie", "colectie", "pagina", "sort"];

export function storefrontQuery(raw = {}) {
  const out = {};
  for (const key of QUERY_KEYS) {
    const value = raw[key];
    if (typeof value === "string" && value.length <= 200) out[key] = value;
  }
  return out;
}

/** Ce desenează magazinul: configurația + datele live ale secțiunilor. */
export async function siteResponse(ctx, { db = defaultPrisma, now = new Date() } = {}) {
  const content = await loadStoreContent(ctx.service, { db, now });
  return { store: ctx.store, config: ctx.config, storeCategories: ctx.categories, content, platformCredit: ctx.platformCredit !== false };
}

export async function productsResponse(ctx, query, { db = defaultPrisma, now = new Date(), pricing } = {}) {
  return listStorefrontProducts({ service: ctx.service, categories: ctx.categories, query: storefrontQuery(query), db, now, ...(pricing ? { pricing } : {}) });
}

/**
 * Coșul validat (fără scrieri). preview=true: coșul de previzualizare al proprietarului (nu e coșul unui client
 * și nu poate deveni comandă).
 */
export async function cartResponse(ctx, body, { db = defaultPrisma, now = new Date(), preview = false, loadCandidates } = {}) {
  const cart = await validateStorefrontCart({ service: ctx.service, lines: body?.lines, db, now, loadCandidates });
  return { ...cart, preview, checkout: checkoutAvailability({ preview }) };
}

export async function productResponse(ctx, productId, { db = defaultPrisma, now = new Date(), pricing } = {}) {
  return getStorefrontProduct({ service: ctx.service, productId, categories: ctx.categories, db, now, ...(pricing ? { pricing } : {}) });
}
