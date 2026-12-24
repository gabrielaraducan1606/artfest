// backend/src/services/fairCatalogPricing.js
//
// Prețul din catalogul public = EXACT prețul pe care POS-ul l-ar încasa pentru aceeași linie.
// Nu există un calcul paralel: se folosesc funcțiile exportate de motorul POS (computeLine,
// pickDiscount, percentOfCents, applyArtfestDiscount) cu aceiași parametri ca priceLine din POS
// (ramura fără preț introdus manual). Motorul POS NU e modificat.
//
// Campaniile catalogului se transformă, la finalizarea prin POS, în intrările POS existente:
//   ARTFEST -> discountBps pe linie (reducere Artfest, vânzătorul primește suma de bază);
//   VENDOR  -> effectiveUnitPriceCents (preț introdus la casă = reducere suportată de vânzător).
// Fără cumul: o linie cu reducere automată POS (ArtfestFairDiscount) nu primește campania.

import {
  applyArtfestDiscount,
  computeLine,
  percentOfCents,
  pickDiscount,
} from "./artfestFairPosService.js";
import {
  ARTFEST_MARKUP_BPS,
  FINANCE_RULES,
  fairSalePriceCents,
  legacyCommissionRuleActive,
} from "../lib/artfestFairPricing.js";
import { isArtfestOwned, lineCommissionBps } from "../lib/artfestFairOwner.js";

/** Calculul POS al unei linii (prețul etichetei / prețul de vânzare din sistem, reducerea automată). */
export function posLine({ line, fair, quantity = 1, discounts = [], now = new Date() }) {
  const listUnitPriceCents = fairSalePriceCents(line);
  if (!Number.isInteger(listUnitPriceCents) || listUnitPriceCents <= 0) return { ok: false, reason: "price_missing" };
  const autoDiscount = pickDiscount(discounts, line, quantity, now, { legacyArtfestFunding: false });
  const owned = isArtfestOwned(line);
  const accessoriesUnitCents = owned ? 0 : Number(line.accessoriesUnitCents) || 0;
  const useDeclaredRule = !owned && !legacyCommissionRuleActive() && Number(line.priceSnapshotCents) > 0;
  const c = computeLine({
    listUnitPriceCents,
    quantity,
    commissionBps: lineCommissionBps(line, fair.commissionBps),
    discount: autoDiscount,
    accessoriesUnitCents,
    ...(useDeclaredRule ? { declaredUnitPriceCents: line.priceSnapshotCents, markupBps: ARTFEST_MARKUP_BPS } : {}),
  });
  // aceleași blocaje ca priceLine (suma vânzătorului nu poate fi negativă)
  let invalid = false;
  if (c.financeRule === FINANCE_RULES.DECLARED_PLUS_MARKUP || c.financeRule === FINANCE_RULES.DISCOUNTED_COMMISSION) {
    invalid = Boolean(c.belowAccessories) || c.vendorNetCents < 0 || c.minUnitVendorNetCents < 0;
  } else if (c.accessoriesCents > 0) {
    invalid = c.vendorNetCents < 0 || c.minUnitVendorNetCents < 0;
  }
  if (invalid) return { ok: false, reason: "price_below_accessories" };
  return { ok: true, c, autoDiscount, listUnitPriceCents };
}

/** Campania se aplică liniei? (activă, în perioadă, țintă potrivită, aprobată) */
export function promoMatches(promo, { line, categoryIds = [], now = new Date() }) {
  if (!promo || promo.status !== "ACTIVE") return false;
  if (promo.startsAt && new Date(promo.startsAt) > now) return false;
  if (promo.endsAt && new Date(promo.endsAt) <= now) return false;
  switch (promo.scope) {
    case "ALL":
      return true;
    case "ARTFEST_OWN":
      return isArtfestOwned(line);
    case "VENDOR":
      return Boolean(promo.vendorId) && line.vendorId === promo.vendorId;
    case "CATEGORY":
      return Boolean(promo.categoryId) && categoryIds.includes(promo.categoryId);
    case "ITEMS":
      return Array.isArray(promo.itemIds) && promo.itemIds.includes(line.id);
    default:
      return false;
  }
}

function vendorConsented(promo, vendorId) {
  const list = Array.isArray(promo?.vendorConsents) ? promo.vendorConsents : [];
  return list.some((c) => c && c.vendorId === vendorId);
}

/**
 * Campania aplicabilă liniei (cel mult una; cea mai mare reducere, apoi cea mai veche).
 * VENDOR: doar produsele participanților, doar cu acordul vânzătorului înregistrat.
 */
export function pickPromo(promos, { line, categoryIds = [], now = new Date(), activationApproved = false }) {
  if (!activationApproved) return null;
  const eligible = (promos || []).filter((p) => {
    if (!promoMatches(p, { line, categoryIds, now })) return false;
    if (p.funding === "VENDOR") return !isArtfestOwned(line) && vendorConsented(p, line.vendorId);
    return true;
  });
  if (!eligible.length) return null;
  return [...eligible].sort((a, b) => {
    if (a.percentBps !== b.percentBps) return b.percentBps - a.percentBps;
    const t = new Date(a.createdAt || 0) - new Date(b.createdAt || 0);
    if (t) return t;
    return a.id < b.id ? -1 : 1;
  })[0];
}

/**
 * Linia cu campania aplicată, exact cum o va calcula POS-ul la finalizare.
 * Întoarce { c, promo, posInput } unde posInput = câmpurile liniei pentru createSale.
 */
export function applyPromoToLine({ base, promo, line, fair, quantity, discounts = [], now = new Date() }) {
  if (!base?.ok) return base;
  const posInput = {};
  // fără cumul cu reducerea automată POS
  if (!promo || base.c.lineDiscountCents > 0 || base.autoDiscount) return { ...base, promo: null, posInput };
  if (promo.funding === "ARTFEST") {
    const discountCents = percentOfCents(base.c.lineGrossCents, promo.percentBps);
    const c = applyArtfestDiscount(base.c, discountCents, "LINE", promo.percentBps);
    // aceeași gardă ca POS: alocarea pe bucăți nu poate da sumă negativă vânzătorului
    if (c.minUnitVendorNetCents < 0) return { ...base, promo: null, posInput, promoBlocked: "manual_discount_unit_split" };
    posInput.discountBps = promo.percentBps;
    return { ...base, c, promo, posInput };
  }
  // VENDOR: prețul efectiv introdus la casă (reducere per bucată, ca în POS)
  const perUnit = percentOfCents(base.listUnitPriceCents, promo.percentBps);
  const effectiveUnitPriceCents = base.listUnitPriceCents - perUnit;
  if (perUnit <= 0 || effectiveUnitPriceCents < 1) return { ...base, promo: null, posInput };
  const owned = isArtfestOwned(line);
  const useDeclaredRule = !owned && !legacyCommissionRuleActive() && Number(line.priceSnapshotCents) > 0;
  const c = computeLine({
    listUnitPriceCents: base.listUnitPriceCents,
    quantity,
    commissionBps: lineCommissionBps(line, fair.commissionBps),
    discount: { type: "FIXED_AMOUNT", amountCents: perUnit, fundingSource: "VENDOR", manual: true },
    accessoriesUnitCents: owned ? 0 : Number(line.accessoriesUnitCents) || 0,
    ...(useDeclaredRule ? { declaredUnitPriceCents: line.priceSnapshotCents, markupBps: ARTFEST_MARKUP_BPS } : {}),
  });
  if (c.vendorNetCents < 0 || c.minUnitVendorNetCents < 0 || c.belowAccessories) {
    return { ...base, promo: null, posInput, promoBlocked: "price_below_accessories" };
  }
  void discounts;
  void now;
  posInput.effectiveUnitPriceCents = effectiveUnitPriceCents;
  return { ...base, c, promo, posInput };
}

/** Ce vede / plătește clientul pentru linie (bani întregi). */
export function customerQuote(result) {
  const c = result.c;
  return {
    unitListCents: c.listUnitPriceCents,
    lineListCents: c.lineListCents,
    lineDiscountCents: c.lineDiscountCents,
    lineTotalCents: c.lineGrossCents,
  };
}

/**
 * Defalcarea financiară (doar Admin): vânzător / Artfest / costul reducerii Artfest.
 * Pentru produsele proprii Artfest: încasarea NU este profit (costul de producție / achiziție nu e
 * cunoscut de sistem).
 */
export function financialBreakdown(result, line) {
  const c = result.c;
  const owned = isArtfestOwned(line);
  const vendorNetCents = owned ? 0 : c.vendorNetCents;
  const artfestCents = c.lineGrossCents - vendorNetCents;
  return {
    owner: owned ? "ARTFEST" : "VENDOR",
    customerPaysCents: c.lineGrossCents,
    vendorNetCents,
    artfestCents,
    accessoriesCents: c.accessoriesCents || 0,
    artfestDiscountCostCents: c.manualDiscount ? c.artfestFundedDiscountCents || 0 : 0,
    vendorDiscountCents: result.promo?.funding === "VENDOR" ? c.lineDiscountCents : 0,
    artfestNegative: artfestCents < 0,
    revenueIsNotProfit: owned,
  };
}
