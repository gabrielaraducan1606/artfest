// backend/src/services/storefront/storefrontPricing.js
//
// Prețul afișat pe un CANAL de vânzare. Regula unică pentru magazinul independent (domeniul propriu); va fi
// refolosită și de checkout-ul de pe domeniul propriu, ca prețul afișat să fie suma datorată.
//
//  - prețul de bază e cel al produsului (același ca în marketplace);
//  - pe domeniul propriu se aplică DOAR promoțiile finanțate integral de furnizor și declarate explicit
//    pentru acest canal (`channels` conține OWN_STORE). Promoțiile Artfest (Produsul zilei, Artizanul
//    săptămânii, colecțiile Artfest, finanțate din comision) rămân exclusiv în marketplace;
//  - o promoție care nu poate fi identificată sigur ca eligibilă NU se aplică.
//
// Calculul (alegerea celei mai bune promoții, procentul, rotunjirea) este cel existent din
// services/productPromotionPrice.js; aici doar se filtrează candidații. Marketplace-ul nu trece pe aici și
// rămâne neschimbat.
//
// Astăzi niciun tip de promoție existent nu poartă `channels`, deci pe domeniul propriu se afișează prețul de
// bază. Promoțiile / codurile distincte pe canal (marketplace / magazin propriu / ambele) se adaugă ulterior
// prin câmpul `channels` al candidatului, fără schimbarea acestei reguli.

import { prisma as defaultPrisma } from "../../db.js";
import {
  applyPromotionPricingToProduct,
  calculateProductPromotionPricing,
  chooseBestPromotion,
  getActiveCollectionPromotionsForProducts,
  getActiveHomepagePromotionsForProducts,
} from "../productPromotionPrice.js";

export const SALES_CHANNELS = Object.freeze({ MARKETPLACE: "MARKETPLACE", OWN_STORE: "OWN_STORE" });

/** Finanțată integral de furnizor: sursa VENDOR și nicio parte din reducere suportată de platformă. */
export function isFullyVendorFunded(promotion) {
  return (
    promotion?.fundingSource === "VENDOR" &&
    Number(promotion.platformDiscountPercent || 0) === 0 &&
    Number(promotion.vendorDiscountPercent || 0) === Number(promotion.totalDiscountPercent || 0)
  );
}

/** Canalele declarate explicit de promoție; lipsa declarației = necunoscut (nu e eligibilă pe domeniul propriu). */
const declaredChannels = (promotion) => (Array.isArray(promotion?.channels) ? promotion.channels : []);

export function promotionAllowedOnOwnStore(promotion) {
  return Boolean(
    promotion?.active && declaredChannels(promotion).includes(SALES_CHANNELS.OWN_STORE) && isFullyVendorFunded(promotion)
  );
}

/** Câmpurile cerute de regulile promoțiilor existente (colecții / homepage). */
export const PRICING_PRODUCT_FIELDS = Object.freeze({
  id: true,
  serviceId: true,
  priceCents: true,
  currency: true,
  orderMode: true,
  category: true,
  styleTags: true,
  occasionTags: true,
  acceptsCustom: true,
});

/**
 * Produsele cu prețul pe domeniul propriu (aceleași câmpuri ca applyPromotionPricingToProduct:
 * priceCents = final, originalPriceCents, hasDiscount, discountPercent, promoLabel).
 * `loadCandidates` e injectabil pentru teste.
 */
export async function applyOwnStorePricing(
  products = [],
  { db = defaultPrisma, now = new Date(), loadCandidates = loadPromotionCandidates } = {}
) {
  if (!Array.isArray(products) || !products.length) return [];
  const promotions = await ownStorePromotions(products, { db, now, loadCandidates });
  return products.map((product) => {
    const pricing = calculateProductPromotionPricing(product, promotions.get(product.id) || null);
    const priced = applyPromotionPricingToProduct(product, pricing);
    // detaliile interne de finanțare nu se trimit clienților
    const { platformDiscountPercent, vendorDiscountPercent, promoFundingSource, promoCollectionId, discount, hasActiveHomepageDiscount, ...rest } = priced;
    return rest;
  });
}

/**
 * Promoția aplicabilă pe domeniul propriu, pe produs (null = niciuna). Aceeași alegere ca applyOwnStorePricing;
 * folosită de coș pentru prețul pe LINIE (variantă), ca în marketplace (cartLinePricing.linePricingFor):
 * promoția se alege pe produs, procentul se aplică pe prețul variantei.
 */
export async function ownStorePromotions(products = [], { db = defaultPrisma, now = new Date(), loadCandidates = loadPromotionCandidates } = {}) {
  const out = new Map();
  if (!Array.isArray(products) || !products.length) return out;
  const candidates = await loadCandidates(products, { db, now });
  for (const product of products) {
    const eligible = (candidates.get(product.id) || []).filter(promotionAllowedOnOwnStore);
    out.set(product.id, chooseBestPromotion(eligible) || null);
  }
  return out;
}

/**
 * Prețul unei bucăți pe domeniul propriu, pornind de la prețul variantei (calculat de lib/variantPricing.js).
 * Doar câmpuri publice (fără finanțarea reducerii).
 */
export function ownStoreUnitPricing(product, unitPriceCents, promotion) {
  const p = calculateProductPromotionPricing({ ...product, priceCents: unitPriceCents }, promotion || null);
  return {
    unitPriceCents: p.finalPriceCents,
    originalUnitPriceCents: p.hasDiscount ? p.originalPriceCents : null,
    hasDiscount: Boolean(p.hasDiscount),
    discountPercent: p.hasDiscount ? Number(p.discount?.totalDiscountPercent || p.discountPercent || 0) : 0,
    promoLabel: p.hasDiscount ? p.discount?.label || p.promoLabel || null : null,
  };
}

/** Toți candidații existenți pentru fiecare produs (aceleași surse ca listele din marketplace). */
export async function loadPromotionCandidates(products, { db = defaultPrisma, now = new Date() } = {}) {
  const [collection, homepage] = await Promise.all([
    getActiveCollectionPromotionsForProducts(products, { db, now }),
    getActiveHomepagePromotionsForProducts(products, { db, now }),
  ]);
  const byProduct = new Map();
  for (const p of products) byProduct.set(p.id, [collection.get(p.id), homepage.get(p.id)].filter(Boolean));
  return byProduct;
}
