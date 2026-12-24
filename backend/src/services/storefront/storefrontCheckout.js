// backend/src/services/storefront/storefrontCheckout.js
//
// Checkout-ul de pe domeniul propriu al unui magazin (comandă fără cont). NU e un sistem paralel: comanda intră
// în aceleași tabele (Order / Shipment / ShipmentItem / ShipmentCommissionSnapshot / InventoryMovement), deci
// apare în dashboardul furnizorului alături de celelalte, cu aceleași fluxuri de AWB, facturare, anulare, retur.
//
// Reutilizează, fără copii ale logicii:
//   - poarta domeniului (domeniu conectat + aprobat, magazin publicat, drept de publicare, abonament activ,
//     doar produsele ACESTUI magazin): ownStoreCheckout.resolveOwnStoreCheckout -> singurul loc care stabilește
//     salesChannel = OWN_STORE;
//   - revalidarea coșului (variante, personalizare, stoc, prețul canalului OWN_STORE): storefrontCart;
//   - formularul (adresă, PF / PJ, telefon, email), gruparea pe magazin, prețul pe linie, transportul (tariful
//     și pragul magazinului / Sameday prin Artfest), numărul comenzii, tokenul de acces fără cont: aceleași
//     funcții ca checkout-ul fără cont din marketplace (routes/chekoutRoutes.js, doar exportate);
//   - rezervarea ATOMICĂ a stocului (inventoryService.reserveOrderStock: UPDATE condiționat -> ultima bucată nu
//     se vinde de două ori, indiferent de canal), istoricul stocului, snapshot-ul de comision pe canal.
// Fără atribuiri de marketing (campanii, influenceri, referral, coduri): nu există pe domeniul propriu.
//
// Protecții: plasarea e pornită implicit doar în mediul local autorizat (config/storefrontCheckout.js); emailurile sunt
// doar PREGĂTITE (nu se trimit); idempotență fără migrație: id-ul comenzii derivă din cheia formularului (cheie primară
// => niciodată două comenzi).
//
// Plata cu cardul = EXACT plata din marketplace (payments/orchestrator.createPaymentForOrder): sesiune Stripe Checkout
// pe contul Artfest, transfer_group order_<id>; comanda devine PAID și furnizorul primește transferul (produse +
// transport - comision 0% OWN_STORE - taxa Stripe alocată) DOAR din webhook (routes/stripeWebhookRoutes.js), niciodată
// din revenirea clientului. Diferențe: întoarcerea pe domeniul VERIFICAT al magazinului (canonicalHost) și numele
// magazinului pe pagina Stripe. Contul Stripe Connect al furnizorului se verifică la ofertă, la plasare și din nou de
// orchestrator chiar înainte de Stripe.

import { STOREFRONT_TEST_NOTICE, storefrontCheckoutFlags } from "../../config/storefrontCheckout.js";
import { listClientInvoicesForOrder } from "../vendorClientInvoices.js";
import crypto from "crypto";
import { prisma as defaultPrisma } from "../../db.js";
import { SALES_CHANNELS, orderSalesChannelData, salesChannelSupported } from "../../lib/salesChannel.js";
import { buildConfigurationKey } from "../../lib/configurationKey.js";
import { resolveVariantPricing } from "../../lib/variantPricing.js";
import { calculateProductPromotionPricing } from "../productPromotionPrice.js";
import { recordOrderMovements, reservationTouches, reserveOrderStock } from "../inventory/inventoryService.js";
import { buildCommissionSnapshot, loadCommissionTerms, saveCommissionSnapshots } from "../commissionSnapshot.js";
import { DeliverySelectionError, alignSnapshotWithOrderAddress, shipmentDeliveryCreate } from "../shipping/deliverySelection.js";
import { FULFILLMENT } from "../shipping/fulfillment.js";
import { assertPlacementCompatible, shipmentFulfillmentData } from "../shipping/checkoutFulfillment.js";
import { createVendorNotification, notifyVendorOnProductSoldOut } from "../notifications.js";
// adresa Artfest Studio + domeniile proprii: aceeași regulă de publicare
import { resolveStorefrontHost } from "./artfestStoreAddress.js";
import { OwnStoreCheckoutError, resolveOwnStoreCheckout } from "./ownStoreCheckout.js";
import { StorefrontCartError, normalizeCartLines, validateStorefrontCart } from "./storefrontCart.js";
import { PRICING_PRODUCT_FIELDS, ownStorePromotions } from "./storefrontPricing.js";
import { consentRecord, storefrontLegalInfo } from "./storefrontLegal.js";
import * as marketplaceCheckout from "../../routes/chekoutRoutes.js";
import { createPaymentForOrder } from "../../payments/orchestrator.js";
import { cardPaymentDeadline } from "../cardPaymentExpiry.js";
import { CardPaymentUnavailableError, VENDOR_STRIPE_STATUS_SELECT, isVendorStripeReady } from "../../payments/vendorStripeStatus.js";

const dec = (n) => Number.parseFloat(Number(n || 0).toFixed(2));
const cents = (n) => Math.round(Number(n || 0) * 100);
const GUEST_ACCESS_DAYS = 90; // ca la checkout-ul fără cont din marketplace
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{20,100}$/;

export const STOREFRONT_PAYMENT_MESSAGES = Object.freeze({
  card_unavailable: "Plata online nu este încă disponibilă pe acest site. Poți plăti ramburs, la livrare.",
  card_store_not_ready: "Plata online nu este disponibilă momentan pentru acest magazin. Poți plăti ramburs, la livrare.",
  payment_init_failed: "Comanda a fost înregistrată, dar plata nu a putut fi pornită. Poți încerca din nou din pagina comenzii.",
});

export class StorefrontCheckoutError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export { storefrontCheckoutFlags };

/** Id-ul comenzii, derivat din cheia de idempotență a formularului (același formular retrimis = aceeași comandă). */
export function storefrontOrderId(serviceId, idempotencyKey) {
  const digest = crypto.createHash("sha256").update(`storefront-order:${serviceId}:${idempotencyKey}`).digest("hex");
  return `sf${digest.slice(0, 30)}`;
}

function tokenSecret(env) {
  const secret = env.STOREFRONT_ORDER_TOKEN_SECRET || env.JWT_SECRET;
  if (!secret) throw new StorefrontCheckoutError(503, "checkout_not_configured", "Finalizarea comenzii nu este disponibilă momentan.");
  return secret;
}

/** Tokenul de acces fără cont (ca la marketplace: în DB doar sha256), reproductibil pentru retrimiterea formularului. */
export function storefrontOrderAccess(orderId, env = process.env) {
  const token = crypto.createHmac("sha256", tokenSecret(env)).update(`storefront-order-access:${orderId}`).digest("hex");
  return { token, tokenHash: crypto.createHash("sha256").update(token).digest("hex") };
}

const CHECKOUT_PRODUCT_SELECT = {
  ...PRICING_PRODUCT_FIELDS,
  id: true,
  title: true,
  images: true,
  priceCents: true,
  category: true,
  currency: true,
  availability: true,
  readyQty: true,
  isActive: true,
  isHidden: true,
  moderationStatus: true,
  orderMode: true,
  shippingWeightGrams: true,
  shippingLengthCm: true,
  shippingWidthCm: true,
  shippingHeightCm: true,
  optionsSchema: true,
  repeatedGroups: true,
  service: {
    select: {
      id: true,
      title: true,
      vendorId: true,
      estimatedShippingFeeCents: true,
      freeShippingThresholdCents: true,
      shippingNotes: true,
      vendor: { select: { billing: true } },
    },
  },
};

const defaultDeps = {
  resolveOwn: resolveOwnStoreCheckout,
  resolveStore: resolveStorefrontHost,
  validateCart: validateStorefrontCart,
  quoteShipping: (args) => marketplaceCheckout.quoteShipping(args),
  loadTerms: loadCommissionTerms,
  notifyVendor: createVendorNotification,
  notifySoldOut: notifyVendorOnProductSoldOut,
  createPayment: createPaymentForOrder,
  loadCandidates: undefined,
};

function translateGateError(error) {
  if (error instanceof OwnStoreCheckoutError || error instanceof StorefrontCartError) {
    return new StorefrontCheckoutError(error.status, error.code, error.message, error.details ? { productIds: error.details.productIds } : {});
  }
  return error;
}

async function loadStoreInfo(db, serviceId) {
  const service = await db.vendorService.findUnique({
    where: { id: serviceId },
    select: { id: true, vendorId: true, title: true, profile: { select: { displayName: true } } },
  });
  if (!service) throw new StorefrontCheckoutError(404, "store_unknown", "Magazinul nu este disponibil.");
  return { id: service.id, vendorId: String(service.vendorId), storeName: service.profile?.displayName || service.title || "Magazin" };
}

/**
 * Coșul revalidat + liniile în formatul checkout-ului marketplace (o singură grupă: magazinul).
 * `host` (public) trece prin poarta domeniului; `serviceId` (previzualizare) e verificat de rută (proprietar).
 */
export async function prepareStorefrontCheckout({ host = null, serviceId = null, lines, db = defaultPrisma, now = new Date(), env = process.env, deps = {} }) {
  const d = { ...defaultDeps, ...deps };
  let input;
  try {
    input = normalizeCartLines(lines);
  } catch (error) {
    throw translateGateError(error);
  }
  const productIds = [...new Set(input.map((l) => l.productId))];

  let sid = serviceId;
  if (host !== null) {
    try {
      sid = (await d.resolveOwn({ host, productIds, db, env, now })).serviceId;
    } catch (error) {
      throw translateGateError(error);
    }
  }
  if (!sid) throw new StorefrontCheckoutError(404, "store_unknown", "Magazinul nu este disponibil.");
  const store = await loadStoreInfo(db, sid);

  let validated;
  try {
    validated = await d.validateCart({ service: { id: store.id }, lines, db, now, ...(d.loadCandidates ? { loadCandidates: d.loadCandidates } : {}) });
  } catch (error) {
    throw translateGateError(error);
  }
  const legal = await storefrontLegalInfo(store);
  const sellable = validated.lines.filter((l) => l.status === "ok" || l.status === "adjusted");
  if (!sellable.length) return { store, validated, legal, cart: [], groups: [], pricingByProductId: new Map() };

  const ids = [...new Set(sellable.map((l) => l.productId))];
  const products = await db.product.findMany({ where: { id: { in: ids }, serviceId: store.id }, select: CHECKOUT_PRODUCT_SELECT });
  const byId = new Map(products.map((p) => [p.id, p]));
  const promotions = await ownStorePromotions(products, { db, now, ...(d.loadCandidates ? { loadCandidates: d.loadCandidates } : {}) });
  const pricingByProductId = new Map(products.map((p) => [p.id, calculateProductPromotionPricing(p, promotions.get(p.id) || null)]));

  const cart = sellable.map((l) => {
    const product = byId.get(l.productId);
    if (!product) throw new StorefrontCheckoutError(409, "cart_changed", "Unele produse din coș s-au modificat. Verifică coșul și confirmă din nou.");
    return {
      productId: l.productId,
      qty: l.qty,
      selectedOptions: l.selectedOptions || {},
      customAnswers: l.customAnswers || {},
      repeatedGroupAnswers: l.repeatedGroupAnswers || {},
      configurationKey: buildConfigurationKey(l.selectedOptions, l.customAnswers, l.repeatedGroupAnswers),
      product,
      variantPricing: resolveVariantPricing(product, l.selectedOptions, { repeatedGroupAnswers: l.repeatedGroupAnswers }),
      unitPriceCents: l.unitPriceCents,
    };
  });
  const groups = marketplaceCheckout.buildCheckoutGroups(cart, pricingByProductId);
  if (groups.length !== 1 || String(groups[0].serviceId) !== String(store.id)) {
    throw new StorefrontCheckoutError(409, "cart_foreign_products", "Pe acest site poți comanda doar produsele acestui magazin.");
  }
  // aceeași regulă de preț pe ambele drumuri (coș și comandă); orice diferență = nu plasăm
  groups[0].items.forEach((item, i) => {
    if (Number(item.finalPriceCents) !== Number(cart[i].unitPriceCents)) {
      throw new StorefrontCheckoutError(409, "price_changed", "Prețul unui produs s-a modificat. Verifică totalul și confirmă din nou.");
    }
  });
  return { store, validated, legal, cart, groups, pricingByProductId };
}

/** Sameday prin Artfest doar cu flags.samedayEnabled; altfel curierul magazinului (calcul) / refuz explicit (plasare). */
function readSelection(raw, flags = {}) {
  const asked = raw?.fulfillment === FULFILLMENT.ARTFEST_SAMEDAY;
  const fulfillment = asked && flags.samedayEnabled === true ? FULFILLMENT.ARTFEST_SAMEDAY : FULFILLMENT.VENDOR_COURIER;
  const expected = raw?.expectedShippingCents;
  return {
    fulfillment,
    method: typeof raw?.method === "string" ? raw.method : "HOME",
    oohId: raw?.oohId ?? null,
    ...(Number.isInteger(expected) && expected >= 0 ? { expectedShippingCents: expected } : {}),
  };
}

/** Contul Stripe Connect al furnizorului poate primi transferuri (aceeași regulă ca marketplace-ul). */
async function vendorCardReady(db, vendorId) {
  if (!vendorId) return false;
  const vendor = await db.vendor.findUnique({ where: { id: String(vendorId) }, select: VENDOR_STRIPE_STATUS_SELECT });
  return isVendorStripeReady(vendor);
}

const cardAvailable = (flags, vendorReady) => flags.cardEnabled && vendorReady;
const cardMessage = (flags, vendorReady) =>
  !flags.cardEnabled ? STOREFRONT_PAYMENT_MESSAGES.card_unavailable : vendorReady ? null : STOREFRONT_PAYMENT_MESSAGES.card_store_not_ready;

/**
 * Întoarcerea din Stripe: DOAR pe domeniul verificat al magazinului (canonicalHost din VendorDomain), niciodată
 * o adresă primită de la client. Local (mediul de test autorizat): <domeniu>.localhost pe portul aplicației.
 */
export function storefrontReturnBase(canonicalHost, { env = process.env, testMode = false } = {}) {
  const host = String(canonicalHost || "").toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) throw new StorefrontCheckoutError(503, "checkout_not_configured", "Finalizarea comenzii nu este disponibilă momentan.");
  if (testMode) {
    const app = new URL(env.APP_URL || env.FRONTEND_URL || "http://localhost:5173");
    if (app.hostname === "localhost" || app.hostname === "127.0.0.1") return `${app.protocol}//${host}.localhost${app.port ? `:${app.port}` : ""}`;
  }
  return `https://${host}`;
}

// tokenul de acces în fragment (#t=), ca la plasare: nu ajunge la server / în loguri / în Referer
export function storefrontReturnUrls(base, orderId, token) {
  const path = `${base}/comanda/${encodeURIComponent(orderId)}`;
  const hash = `#t=${encodeURIComponent(token)}`;
  return { successUrl: `${path}?plata=confirmare${hash}`, cancelUrl: `${path}?plata=anulata${hash}` };
}

function paymentMethodsView(flags, shipment, vendorReady = false) {
  const requiresCard = shipment?.selectedFulfillment === FULFILLMENT.ARTFEST_SAMEDAY;
  return [
    {
      code: "COD",
      label: "Plata ramburs, la livrare",
      available: !requiresCard,
      ...(requiresCard ? { message: "Livrarea aleasă se plătește doar online, cu cardul." } : {}),
    },
    { code: "CARD", label: "Plata online cu cardul", available: cardAvailable(flags, vendorReady), ...(cardMessage(flags, vendorReady) ? { message: cardMessage(flags, vendorReady) } : {}) },
  ];
}

function shippingView(shipment, flags) {
  if (!shipment) return null;
  const options = shipment.fulfillmentOptions || {};
  const vendor = options.VENDOR_COURIER || null;
  const sameday = options.ARTFEST_SAMEDAY || null;
  return {
    selected: shipment.selectedFulfillment || FULFILLMENT.VENDOR_COURIER,
    priceCents: shipment.price == null ? null : cents(shipment.price),
    qualifiesFreeShipping: Boolean(shipment.qualifiesFreeShipping),
    freeShippingThresholdCents: shipment.freeShippingThreshold == null ? null : cents(shipment.freeShippingThreshold),
    notes: shipment.shippingNotes || null,
    unavailableMessage: shipment.priceUnavailable ? shipment.priceUnavailableMessage || null : null,
    options: [
      vendor && {
        code: FULFILLMENT.VENDOR_COURIER,
        label: "Livrare prin curier la adresă",
        available: Boolean(vendor.available),
        priceCents: vendor.price == null ? null : cents(vendor.price),
        qualifiesFreeShipping: Boolean(vendor.qualifiesFreeShipping),
        message: vendor.message || null,
      },
      sameday && {
        code: FULFILLMENT.ARTFEST_SAMEDAY,
        label: "Sameday (adresă, easybox sau Sameday Point)",
        // Sameday prin Artfest pe domeniul propriu: oprit în această etapă (curieratul nu se modifică)
        available: Boolean(sameday.available) && flags.samedayEnabled === true,
        priceCents: sameday.price == null ? null : cents(sameday.price),
        methods: sameday.methods || [],
        message: flags.samedayEnabled === true ? sameday.message || null : "Livrarea prin Sameday nu este încă disponibilă pe acest site.",
      },
    ].filter(Boolean),
  };
}

function summaryView(validated, shipment) {
  const productsCents = validated.summary.totalCents;
  const shippingCents = shipment && shipment.price != null ? cents(shipment.price) : null;
  return {
    ...validated.summary,
    productsCents,
    shippingCents,
    grandTotalCents: shippingCents == null ? null : productsCents + shippingCents,
  };
}

/** Sumarul de checkout: coșul revalidat, transportul (dacă adresa e completă), plățile eligibile, documentele. */
export async function storefrontCheckoutQuote({ host = null, serviceId = null, body = {}, preview = false, db = defaultPrisma, now = new Date(), env = process.env, deps = {} }) {
  const d = { ...defaultDeps, ...deps };
  const flags = storefrontCheckoutFlags(env);
  const prep = await prepareStorefrontCheckout({ host, serviceId, lines: body.lines, db, now, env, deps });
  const address = marketplaceCheckout.buildNormalizedShippingAddress(body.address || {});
  const addressError = marketplaceCheckout.validateShippingAddress(address);

  let shipment = null;
  let shippingError = null;
  if (prep.groups.length && !addressError) {
    try {
      const quote = await d.quoteShipping({
        groups: prep.groups,
        selections: { [prep.store.id]: readSelection(body.selection, flags) },
        address,
        allowUnpriced: true,
      });
      shipment = quote.shipments?.[0] || null;
    } catch (error) {
      if (!(error instanceof DeliverySelectionError)) throw error;
      shippingError = { code: error.code, message: error.message };
    }
  }
  const vendorReady = flags.cardEnabled ? await vendorCardReady(db, prep.store.vendorId) : false;
  return {
    store: { name: prep.store.storeName },
    cart: prep.validated,
    addressComplete: !addressError,
    addressMessage: addressError?.message || null,
    shipping: shippingView(shipment, flags),
    shippingError,
    paymentMethods: paymentMethodsView(flags, shipment, vendorReady),
    summary: summaryView(prep.validated, shipment),
    legal: prep.legal,
    canPlace: !preview && flags.placeEnabled,
    testNotice: !preview && flags.placeEnabled && flags.testMode ? STOREFRONT_TEST_NOTICE : null,
    placeMessage: preview
      ? "În previzualizare poți testa checkout-ul, dar nu se plasează comenzi."
      : flags.placeEnabled
        ? null
        : "Finalizarea comenzilor direct pe acest site nu este încă disponibilă.",
  };
}

/** Rândul ShipmentItem: aceleași câmpuri și formule ca la checkout-ul marketplace (fără coduri / colecții de atribuire). */
export function ownStoreShipmentItemRow(item, shipmentId, reservation) {
  const qty = Math.max(1, Number(item.qty || 1));
  const finalUnitPrice = Number(item.price || 0);
  const originalUnitPrice = Number(item.originalPrice ?? item.price ?? 0);
  const hasDiscount = item.hasDiscount === true && originalUnitPrice > finalUnitPrice;
  const platformDiscountPercent = hasDiscount ? Number(item.platformDiscountPercent || 0) : 0;
  const vendorDiscountPercent = hasDiscount ? Number(item.vendorDiscountPercent || 0) : 0;
  return {
    shipmentId,
    productId: item.productId,
    title: item.title,
    qty,
    price: dec(finalUnitPrice),
    selectedOptions: item.selectedOptions || {},
    customAnswers: item.customAnswers || {},
    repeatedGroupAnswers: item.repeatedGroupAnswers || {},
    configurationKey: item.configurationKey || "default",
    originalPrice: hasDiscount ? dec(originalUnitPrice) : null,
    discountAmount: hasDiscount ? dec((originalUnitPrice - finalUnitPrice) * qty) : 0,
    platformDiscountPercent,
    vendorDiscountPercent,
    platformDiscountAmount: hasDiscount ? dec((originalUnitPrice * platformDiscountPercent * qty) / 100) : 0,
    vendorDiscountAmount: hasDiscount ? dec((originalUnitPrice * vendorDiscountPercent * qty) / 100) : 0,
    promoCollectionId: item.promoCollectionId || null,
    promoFundingSource: item.promoFundingSource || null,
    homepageFeatureId: item.homepageFeatureId || null,
    discountSource: item.discountSource || null,
    ...marketplaceCheckout.variantSnapshotFields(reservation, item),
  };
}

const STOCK_ERRORS = Object.freeze({
  insufficient_stock: "Stocul unui produs s-a modificat între timp. Verifică coșul și confirmă din nou.",
  product_sold_out: "Un produs din coș s-a epuizat între timp. Verifică coșul și confirmă din nou.",
  product_unavailable: "Un produs din coș nu mai este disponibil. Verifică coșul și confirmă din nou.",
  product_not_found: "Un produs din coș nu mai există. Verifică coșul și confirmă din nou.",
});

function readCustomer(body) {
  const ct = String(body.customerType || "").toUpperCase() === "PJ" ? "PJ" : "PF";
  const address = marketplaceCheckout.buildNormalizedShippingAddress(body.address || {});
  const addressError = marketplaceCheckout.validateShippingAddress(address);
  if (addressError) throw new StorefrontCheckoutError(400, addressError.error, addressError.message);
  let billing = null;
  let contact = null;
  if (ct === "PJ") {
    billing = marketplaceCheckout.buildNormalizedBillingAddress(body.billingAddress || {});
    const companyError = marketplaceCheckout.validateBillingCompany(billing);
    if (companyError) throw new StorefrontCheckoutError(400, companyError.error, companyError.message);
    // persoana de contact = cel care primește coletul (aceleași validări ca în marketplace)
    contact = marketplaceCheckout.buildNormalizedContactPerson({ firstName: address.firstName, lastName: address.lastName, email: address.email, phone: address.phone });
    const contactError = marketplaceCheckout.validateContactPerson(contact);
    if (contactError) throw new StorefrontCheckoutError(400, contactError.error, contactError.message);
  }
  const notes = String(body.notes ?? address.notes ?? "").trim().slice(0, 1000);
  return { ct, address: { ...address, notes }, billing, contact };
}

async function findExistingOrder(db, orderId) {
  return db.order.findUnique({ where: { id: orderId }, select: { id: true, orderNumber: true, total: true, paymentMethod: true, shipments: { select: { serviceId: true } } } });
}

function replayResponse(order, serviceId, env) {
  if (!order.shipments?.every((s) => String(s.serviceId) === String(serviceId))) {
    throw new StorefrontCheckoutError(409, "idempotency_conflict", "Comanda nu a putut fi plasată. Reîncarcă pagina și încearcă din nou.");
  }
  return { replayed: true, orderId: order.id, orderNumber: order.orderNumber, accessToken: storefrontOrderAccess(order.id, env).token, totalCents: cents(order.total), paymentMethod: order.paymentMethod };
}

/** Plasarea comenzii pe domeniul propriu (fără cont). */
/**
 * storefrontCustomerId: contul clientului ACESTUI magazin, deja verificat de rută (sesiune legată de magazin +
 * drept Business activ). Lipsă = comandă fără cont, exact ca înainte.
 */
export async function placeStorefrontOrder({ host, body = {}, meta = {}, storefrontCustomerId = null, db = defaultPrisma, now = new Date(), env = process.env, deps = {} }) {
  const d = { ...defaultDeps, ...deps };
  const flags = storefrontCheckoutFlags(env);
  if (!flags.placeEnabled) throw new StorefrontCheckoutError(503, "checkout_not_available", "Finalizarea comenzilor direct pe acest site nu este încă disponibilă.");
  if (!salesChannelSupported()) throw new StorefrontCheckoutError(503, "checkout_not_configured", "Finalizarea comenzii nu este disponibilă momentan.");

  const key = typeof body.idempotencyKey === "string" ? body.idempotencyKey : "";
  if (!IDEMPOTENCY_KEY_RE.test(key)) throw new StorefrontCheckoutError(400, "idempotency_key_required", "Reîncarcă pagina și încearcă din nou.");

  // magazinul (fără verificarea produselor): o retrimitere a aceluiași formular găsește comanda deja creată,
  // chiar dacă între timp produsul s-a epuizat din cauza ei
  const site = await d.resolveStore({ db, host, env, now });
  if (site.state === "suspended") throw new StorefrontCheckoutError(410, "store_suspended", "Magazinul nu acceptă comenzi momentan.");
  if (site.state !== "live" || !site.store?.serviceId) throw new StorefrontCheckoutError(404, "store_unknown", "Magazinul nu este disponibil.");
  const orderId = storefrontOrderId(String(site.store.serviceId), key);
  const existing = await findExistingOrder(db, orderId);
  if (existing) return replayResponse(existing, site.store.serviceId, env);

  const pm = String(body.paymentMethod || "").toUpperCase();
  if (pm !== "COD" && pm !== "CARD") throw new StorefrontCheckoutError(400, "payment_method_unavailable", "Alege metoda de plată.");
  if (pm === "CARD" && !flags.cardEnabled) throw new StorefrontCheckoutError(400, "payment_method_unavailable", STOREFRONT_PAYMENT_MESSAGES.card_unavailable);
  const customer = readCustomer(body);

  const prep = await prepareStorefrontCheckout({ host, lines: body.lines, db, now, env, deps });
  if (!prep.validated.ready || !prep.groups.length) {
    throw new StorefrontCheckoutError(409, "cart_changed", "Unele produse din coș s-au modificat. Verifică coșul și confirmă din nou.", { cart: prep.validated });
  }
  // documentele legale provizorii (nevalidate juridic) sunt acceptate doar în mediul local autorizat
  if (!flags.testMode && !prep.legal.final) {
    throw new StorefrontCheckoutError(503, "legal_documents_missing", "Finalizarea comenzilor direct pe acest site nu este încă disponibilă.");
  }
  const consents = consentRecord(prep.legal, body.acceptedDocuments, { now });
  if (!consents) throw new StorefrontCheckoutError(400, "consents_required", "Pentru a plasa comanda trebuie să accepți documentele afișate.");

  const store = prep.store;
  // contul Stripe Connect al furnizorului, ÎNAINTE de comandă (altfel ar rămâne o comandă CARD imposibil de plătit)
  if (pm === "CARD" && !(await vendorCardReady(db, store.vendorId))) {
    throw new StorefrontCheckoutError(409, "card_store_not_ready", STOREFRONT_PAYMENT_MESSAGES.card_store_not_ready);
  }
  // alegerea Sameday trimisă direct, cu livrarea oprită pe site: refuz, nu o schimbăm pe tăcute
  if (body.selection?.fulfillment === FULFILLMENT.ARTFEST_SAMEDAY && flags.samedayEnabled !== true) {
    throw new StorefrontCheckoutError(409, "sameday_unavailable", "Livrarea prin Sameday nu este încă disponibilă pe acest site.");
  }
  const selections = { [store.id]: readSelection(body.selection, flags) };
  let quote;
  try {
    quote = await d.quoteShipping({ groups: prep.groups, selections, address: customer.address, allowUnpriced: false });
    assertPlacementCompatible({ quote, selections, paymentMethod: pm });
  } catch (error) {
    if (error instanceof DeliverySelectionError) {
      throw new StorefrontCheckoutError(Number.isInteger(error.httpStatus) ? error.httpStatus : 400, error.code, error.message);
    }
    throw error;
  }
  const shipmentQuote = quote.shipments?.[0];
  if (!shipmentQuote || String(shipmentQuote.serviceId) !== String(store.id)) {
    throw new StorefrontCheckoutError(409, "cart_changed", "Unele produse din coș s-au modificat. Verifică coșul și confirmă din nou.");
  }

  const items = prep.groups[0].items;
  const subtotal = dec(items.reduce((s, it) => s + Number(it.price || 0) * Number(it.qty || 0), 0));
  const shippingTotal = dec(quote.totalShipping);
  const total = dec(subtotal + shippingTotal);
  // totalul văzut de client: dacă s-a schimbat ceva (preț, transport), clientul reconfirmă
  const expected = body.expectedTotalCents;
  if (!Number.isInteger(expected) || expected !== cents(total)) {
    throw new StorefrontCheckoutError(409, "total_changed", "Totalul comenzii s-a modificat. Verifică noul total și confirmă din nou.", {
      summary: { productsCents: cents(subtotal), shippingCents: cents(shippingTotal), grandTotalCents: cents(total) },
    });
  }

  const termsFor = await d.loadTerms([store.vendorId], { db });
  const access = storefrontOrderAccess(orderId, env);
  const { ct, address, billing, contact } = customer;
  const customerName = marketplaceCheckout.buildFullName(address);
  let reservation = null;
  let shipmentId = null;

  let order;
  try {
    order = await db.$transaction(async (tx) => {
      reservation = await reserveOrderStock(tx, prep.cart);
      const created = await tx.order.create({
        data: {
          id: orderId,
          orderNumber: marketplaceCheckout.generateOrderNumber(),
          // canalul îl stabilește RUTA (domeniul propriu verificat), niciodată clientul
          ...orderSalesChannelData(SALES_CHANNELS.OWN_STORE),
          userId: null,
          isGuestOrder: true,
          customerName: customerName || null,
          customerEmail: address.email || null,
          customerPhone: address.phone || null,
          guestAccessTokenHash: access.tokenHash,
          guestAccessExpiresAt: new Date(now.getTime() + GUEST_ACCESS_DAYS * 24 * 60 * 60 * 1000),
          ...(storefrontCustomerId ? { storefrontCustomerId: String(storefrontCustomerId) } : {}),
          checkoutConsents: consents,
          checkoutIp: meta.ip || null,
          checkoutUserAgent: String(meta.userAgent || "").trim().slice(0, 500) || null,
          status: "PENDING",
          paymentMethod: pm,
          currency: "RON",
          subtotal,
          shippingTotal,
          total,
          shippingAddress: address,
          billingAddress: ct === "PJ" ? billing : null,
          contactPerson: ct === "PJ" ? contact : null,
          shipToDifferentAddress: ct === "PJ",
          customerType: ct,
        },
      });
      const shipment = await tx.shipment.create({
        data: {
          orderId: created.id,
          vendorId: store.vendorId,
          serviceId: store.id,
          method: shipmentQuote.method === "LOCKER" ? "LOCKER" : "COURIER",
          lockerId: shipmentQuote.lockerId || null,
          price: dec(shipmentQuote.price),
          status: "PENDING",
          ...shipmentDeliveryCreate(alignSnapshotWithOrderAddress(shipmentQuote.delivery, address, address)),
          ...shipmentFulfillmentData(shipmentQuote),
        },
      });
      shipmentId = shipment.id;
      const rows = items.map((item) => ownStoreShipmentItemRow(item, shipment.id, reservation));
      await tx.shipmentItem.createMany({ data: rows });
      await saveCommissionSnapshots(tx, [
        buildCommissionSnapshot({
          salesChannel: SALES_CHANNELS.OWN_STORE,
          shipment,
          items: rows,
          currency: created.currency || "RON",
          terms: termsFor(store.vendorId),
        }),
      ]);
      if (reservationTouches(reservation, items)) {
        await recordOrderMovements(tx, {
          orderId: created.id,
          shipmentId: shipment.id,
          items: await tx.shipmentItem.findMany({
            where: { shipmentId: shipment.id },
            select: { id: true, productId: true, qty: true, selectedOptions: true, variantIdSnapshot: true },
          }),
          reservation,
        });
      }
      return created;
    });
  } catch (error) {
    // aceeași cheie trimisă de două ori simultan: a doua tranzacție cade pe cheia primară -> comanda existentă
    if (error?.code === "P2002") {
      const again = await findExistingOrder(db, orderId);
      if (again) return replayResponse(again, store.id, env);
    }
    const message = STOCK_ERRORS[error?.message];
    if (message) throw new StorefrontCheckoutError(409, error.message, message);
    throw error;
  }

  const notifications = await notifyAfterPlacement({ order, shipmentId, store, customerName, soldOutProductIds: reservation?.soldOutProductIds || [], d, flags });

  // plata cu cardul: sesiunea Stripe se deschide DUPĂ ce comanda și rezervarea stocului sunt salvate (ca în marketplace);
  // un eșec aici nu pierde comanda: clientul reîncearcă din pagina ei (startStorefrontPayment)
  let payment = null;
  let paymentError = null;
  if (pm === "CARD") {
    try {
      payment = await openStorefrontPayment({ order, store, site, accessToken: access.token, env, flags, d });
    } catch (error) {
      console.error("[storefront-checkout] inițierea plății a eșuat", { orderId: order.id, code: error?.code });
      paymentError = paymentErrorView(error);
    }
  }

  return {
    replayed: false,
    orderId: order.id,
    orderNumber: order.orderNumber,
    accessToken: access.token,
    totalCents: cents(order.total),
    paymentMethod: order.paymentMethod,
    ...(pm === "CARD" ? { payment: payment ? { redirectUrl: payment.redirectUrl } : null, paymentError } : {}),
    notifications,
  };
}

const paymentErrorView = (error) =>
  error instanceof CardPaymentUnavailableError
    ? { code: error.code, message: error.message }
    : { code: "payment_init_failed", message: STOREFRONT_PAYMENT_MESSAGES.payment_init_failed };

/** Sesiunea Stripe a comenzii (mecanismul marketplace-ului), cu întoarcerea pe domeniul verificat al magazinului. */
async function openStorefrontPayment({ order, store, site, accessToken, env, flags, d }) {
  const base = storefrontReturnBase(site.canonicalHost, { env, testMode: flags.testMode });
  return d.createPayment(
    { ...order, isGuestOrder: true, userId: null },
    {
      returnUrls: storefrontReturnUrls(base, order.id, accessToken),
      label: `Comanda ${order.orderNumber} – ${store.storeName}`.slice(0, 250),
    }
  );
}

/**
 * Reluarea plății (sesiune abandonată, expirată sau eșuată), din pagina comenzii de pe domeniul magazinului.
 * Aceleași verificări ca la afișarea comenzii (domeniu, token, magazin) + comanda CARD neplătită; orchestratorul
 * închide sesiunile anterioare și refuză dacă o plată e deja reușită sau în curs.
 */
export async function startStorefrontPayment({ host, orderId, token, db = defaultPrisma, now = new Date(), env = process.env, deps = {} }) {
  const d = { ...defaultDeps, ...deps };
  const flags = storefrontCheckoutFlags(env);
  if (!flags.cardEnabled) throw new StorefrontCheckoutError(400, "payment_method_unavailable", STOREFRONT_PAYMENT_MESSAGES.card_unavailable);
  const { site, order } = await loadOwnOrder({ host, orderId, token, db, now, env, d, select: { ...ORDER_VIEW_SELECT, userId: true, isGuestOrder: true, paidAt: true, guestAccessTokenHash: true } });
  if (order.paymentMethod !== "CARD") throw new StorefrontCheckoutError(409, "payment_method_unavailable", "Această comandă se plătește ramburs, la livrare.");
  if (order.paidAt) throw new StorefrontCheckoutError(409, "order_already_paid", "Această comandă este deja plătită.");
  if (order.status !== "PENDING") throw new StorefrontCheckoutError(409, "order_not_payable", "Această comandă nu mai poate fi achitată în starea actuală.");
  const store = { storeName: site.store.storeName || site.store.name || "Magazin" };
  try {
    const payment = await openStorefrontPayment({ order, store, site, accessToken: token, env, flags, d });
    return { redirectUrl: payment.redirectUrl };
  } catch (error) {
    if (error instanceof CardPaymentUnavailableError) throw new StorefrontCheckoutError(error.status || 409, error.code, error.message);
    throw error;
  }
}

/**
 * Notificări după plasare. În aplicație (furnizorul): ca la marketplace. Emailurile (confirmarea clientului,
 * „comandă nouă” la furnizor) sunt doar PREGĂTITE în această etapă: nu se trimite nimic.
 */
async function notifyAfterPlacement({ order, shipmentId, store, customerName, soldOutProductIds, d, flags }) {
  const shortId = String(shipmentId || order.id).slice(-6).toUpperCase();
  // cardul: comanda e încă neplătită; plata o confirmă doar webhook-ul Stripe (nu se expediază înainte)
  const awaitingCard = order.paymentMethod === "CARD";
  try {
    await d.notifyVendor(store.vendorId, {
      type: "order",
      title: awaitingCard ? `Comandă nouă pe site-ul propriu, în așteptarea plății (#${shortId})` : `Comandă nouă pe site-ul propriu (#${shortId})`,
      body:
        `${customerName || "Client"} a plasat o comandă pe ${store.storeName} – total ${Number(order.total).toFixed(2)} ${order.currency || "RON"}.` +
        (awaitingCard ? " Plata online nu este încă confirmată: pregătește comanda după confirmare." : ""),
      link: "/vendor/orders",
    });
  } catch (error) {
    console.error("[storefront-checkout] notificarea furnizorului a eșuat", { code: error?.code });
  }
  for (const productId of new Set(soldOutProductIds)) {
    try {
      await d.notifySoldOut(productId);
    } catch (error) {
      console.error("[storefront-checkout] notificarea de stoc epuizat a eșuat", { code: error?.code });
    }
  }
  return {
    emails: [
      { kind: "customer_order_confirmation", sent: false },
      { kind: "vendor_new_order", sent: false },
    ].map((e) => ({ ...e, reason: flags.emailsEnabled ? null : "emails_disabled_in_this_stage" })),
  };
}

export const ORDER_VIEW_SELECT = {
  id: true,
  orderNumber: true,
  createdAt: true,
  status: true,
  paymentMethod: true,
  paidAt: true,
  salesChannel: true,
  currency: true,
  subtotal: true,
  shippingTotal: true,
  total: true,
  customerName: true,
  shippingAddress: true,
  shipments: {
    select: {
      serviceId: true,
      status: true,
      items: { select: { productId: true, title: true, qty: true, price: true, originalPrice: true, selectedOptions: true, customAnswers: true, repeatedGroupAnswers: true } },
    },
  },
};

/**
 * Confirmarea / urmărirea comenzii, pe domeniul magazinului. Accesul: id + tokenul primit la plasare (în DB doar
 * hash-ul), DOAR pentru comenzile acestui magazin; altfel 404 (fără să spunem dacă există).
 */
/** Comanda acestui magazin, accesată cu tokenul primit la plasare (altfel 404, fără să spunem dacă există). */
async function loadOwnOrder({ host, orderId, token, db, now, env, d, select }) {
  const notFound = () => new StorefrontCheckoutError(404, "order_not_found", "Comanda nu a fost găsită.");
  if (typeof orderId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(orderId) || typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) throw notFound();
  const site = await d.resolveStore({ db, host, env, now });
  if (site.state !== "live" || !site.store?.serviceId) throw notFound();
  const serviceId = String(site.store.serviceId);
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const order = await db.order.findFirst({ where: { id: orderId, guestAccessTokenHash: tokenHash, guestAccessExpiresAt: { gt: now } }, select });
  if (!order || !order.shipments.length || !order.shipments.every((s) => String(s.serviceId) === serviceId)) throw notFound();
  if (order.salesChannel && order.salesChannel !== SALES_CHANNELS.OWN_STORE) throw notFound();
  return { site, order };
}

/**
 * Starea plății, doar din baza de date (paidAt îl scrie webhook-ul Stripe după confirmare; revenirea clientului din
 * Stripe NU schimbă nimic): paid | awaiting | cancelled | refunded | cod.
 */
export function paymentView(order, flags) {
  if (order.paymentMethod !== "CARD") return { method: order.paymentMethod, state: "cod", canPay: false };
  if (order.paidAt) {
    return { method: "CARD", state: order.status === "CANCELLED" ? "refunded_or_cancelled" : "paid", paidAt: order.paidAt, canPay: false };
  }
  if (order.status === "CANCELLED") return { method: "CARD", state: "cancelled", canPay: false };
  // termenul de plată: doar când regula de expirare e activă pentru comandă (null în DRY_RUN / inactivă)
  const payUntil = cardPaymentDeadline(order)?.toISOString() || null;
  return { method: "CARD", state: "awaiting", canPay: order.status === "PENDING" && flags.cardEnabled, ...(payUntil ? { payUntil } : {}) };
}

/** Comanda acestui magazin, autorizată cu codul de acces (aceeași verificare ca la confirmare). Doar id-ul. */
export async function authorizeStorefrontOrder({ host, orderId, token, db = defaultPrisma, now = new Date(), env = process.env, deps = {} }) {
  const d = { ...defaultDeps, ...deps };
  const { order } = await loadOwnOrder({ host, orderId, token, db, now, env, d, select: { id: true } });
  return order.id;
}

export async function getStorefrontOrder({ host, orderId, token, db = defaultPrisma, now = new Date(), env = process.env, deps = {} }) {
  const d = { ...defaultDeps, ...deps };
  const { order } = await loadOwnOrder({ host, orderId, token, db, now, env, d, select: ORDER_VIEW_SELECT });
  return storefrontOrderView(order, { db, env });
}

/** Vederea unei comenzi a magazinului (pagina comenzii fără cont și contul clientului). */
export async function storefrontOrderView(order, { db = defaultPrisma, env = process.env } = {}) {
  // facturile EMISE de furnizor pentru comandă (descărcare cu același cod de acces, din antet)
  const invoices = await Promise.resolve()
    .then(() => listClientInvoicesForOrder({ db, orderId: order.id }))
    .catch(() => []);
  const flags = storefrontCheckoutFlags(env);
  const address = order.shippingAddress || {};
  return {
    orderNumber: order.orderNumber,
    createdAt: order.createdAt,
    status: order.status,
    paymentMethod: order.paymentMethod,
    payment: paymentView(order, flags),
    currency: order.currency || "RON",
    productsCents: cents(order.subtotal),
    shippingCents: cents(order.shippingTotal),
    totalCents: cents(order.total),
    customerName: order.customerName || null,
    delivery: { city: address.city || "", county: address.county || "", street: address.street || "" },
    shipmentStatus: order.shipments[0].status,
    invoices: invoices.map((inv) => ({ id: inv.id, label: [inv.series, inv.number].filter(Boolean).join(" "), issueDate: inv.issueDate })),
    items: order.shipments.flatMap((s) =>
      s.items.map((it) => ({
        productId: it.productId,
        title: it.title,
        qty: it.qty,
        unitPriceCents: cents(it.price),
        originalUnitPriceCents: it.originalPrice == null ? null : cents(it.originalPrice),
        selectedOptions: it.selectedOptions || {},
        customAnswers: it.customAnswers || {},
      }))
    ),
  };
}
