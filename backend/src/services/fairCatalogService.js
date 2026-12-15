// backend/src/services/fairCatalogService.js
//
// Catalogul public al târgului (artfest.ro/cadou): CITEȘTE inventarul târgului, nu îl modifică.
//  - sursa unică: ArtfestFairInventoryItem (aceleași reguli de vandabilitate ca POS: saleBlockReasons),
//    fără „vânzări închise” (catalogul rămâne disponibil și când POS-ul e închis);
//  - prețul = calculul POS (fairCatalogPricing), cu reducerea automată POS dacă există;
//  - stoc fizic (availableQty) / rezervat (rezervări care țin stocul, lib/fairReservationHolds.js) /
//    disponibil = fizic − retururi în pregătire − rezervat. Aceeași regulă e aplicată și de POS;
//  - produs rezervat integral = vizibil, „Rezervat temporar”, fără posibilitate de rezervare;
//  - endpointul public întoarce DOAR câmpurile de catalog (fără prețul declarat al vânzătorului,
//    comisioane, accesorii ca sume, note interne, coduri interne, date de contact).
//  - cache în memorie, maximum 60 s, cu o singură reconstruire simultană (single-flight).

import { prisma } from "../db.js";
import { ARTFEST_FAIR_KEY } from "../config/artfestFair.js";
import {
  CATALOG_CACHE_TTL_MS,
  DEFAULT_CATALOG_TEXTS,
  PUBLIC_PAYMENT_METHODS,
  RESERVATION_LIMITS,
  promoActivationApproved,
} from "../config/artfestFairCatalog.js";
import { foldSearchText, saleBlockReasons } from "./artfestFairPosService.js";
import { isArtfestOwned, distinctIds } from "../lib/artfestFairOwner.js";
import { applyPromoToLine, customerQuote, pickPromo, posLine } from "./fairCatalogPricing.js";
import { bucharestDate, plainDescription, sha256 } from "../lib/fairCatalogFormat.js";
import { holdQtyMap, loadReservationHolds } from "../lib/fairReservationHolds.js";

// motive POS care NU exclud produsul din catalog: prețul de vânzare din sistem e cunoscut, doar
// eticheta fizică e veche / fără preț (la casă prețul se introduce după sistem)
const TOLERATED_REASONS = new Set(["label_outdated", "label_blank_price"]);

const ITEM_SELECT = {
  id: true,
  fairId: true,
  registrationId: true,
  vendorId: true,
  productId: true,
  serviceId: true,
  variantKey: true,
  variantLabel: true,
  titleSnapshot: true,
  storeNameSnapshot: true,
  imageUrlSnapshot: true,
  priceSnapshotCents: true,
  finalPriceCents: true,
  accessories: true,
  accessoriesUnitCents: true,
  barcode: true,
  labelPriceCents: true,
  labelGeneratedAt: true,
  availableQty: true,
  receivedQty: true,
  soldQty: true,
  returnedQty: true,
  status: true,
  saleBlockedAt: true,
  receivedAt: true,
  createdAt: true,
};

export async function findCatalogFair(db = prisma) {
  return db.artfestFair.findUnique({
    where: { key: ARTFEST_FAIR_KEY },
    select: { id: true, key: true, title: true, city: true, venue: true, startsAt: true, endsAt: true, commissionBps: true, salesOpen: true },
  });
}

/** Momentul după care nu se mai primesc solicitări (setări -> sfârșitul târgului). */
export function reservationsCloseAt(settings, fair) {
  return settings?.reservationsCloseAt || fair?.endsAt || null;
}

/** Rezervările sunt deschise ACUM? (setare + înainte de închidere; fără dată de închidere = închise) */
export function reservationsOpen(settings, fair, now = new Date()) {
  if (!settings?.catalogEnabled || !settings?.reservationsEnabled) return false;
  const closeAt = reservationsCloseAt(settings, fair);
  if (!closeAt) return false;
  return now < new Date(closeAt);
}

export async function heldInPreparingReturns(db, fairId) {
  const map = new Map();
  const preparing = await db.artfestFairReturn.findMany({ where: { fairId, status: "PREPARING" }, select: { id: true } });
  if (!preparing.length) return map;
  const lines = await db.artfestFairReturnLine.findMany({
    where: { returnId: { in: preparing.map((r) => r.id) } },
    select: { inventoryItemId: true, qtyFromStock: true },
  });
  for (const l of lines) map.set(l.inventoryItemId, (map.get(l.inventoryItemId) || 0) + (l.qtyFromStock || 0));
  return map;
}

/**
 * Cantitățile rezervate (confirmate până la termen + neconfirmate cel mult 12 h), excluse din
 * disponibilul pentru vânzare. Expirarea se calculează la citire (vezi lib/fairReservationHolds.js).
 */
export async function reservedQtyByItem(db, fairId, { excludeReservationId = null, itemIds = null, now = new Date() } = {}) {
  return holdQtyMap(await loadReservationHolds(db, { fairId, itemIds, now, excludeReservationId }));
}

// participare încheiată (retragere / anulare / respingere): produsele nu se mai vând în numele vânzătorului
const PARTICIPATION_ENDED = new Set(["WITHDRAWN", "CANCELLED", "REJECTED"]);

/**
 * Starea disponibilității fizice la căsuță, DERIVATĂ din aceleași date ca POS (contoarele liniei,
 * statusul înscrierii, blocarea la vânzare, retururile în pregătire, motivele saleBlockReasons).
 * Doar pentru afișare / filtrare în Admin: vizibilitatea publică rămâne decisă de motivele POS.
 */
export function availabilityStatus({ item, registration, reasons = [], heldQty = 0 }) {
  const owned = isArtfestOwned(item);
  if (item.status === "CANCELLED" || (!owned && registration && PARTICIPATION_ENDED.has(registration.status))) return "withdrawn";
  if (item.status === "DRAFT" || item.status === "SUBMITTED") return "not_received";
  if (item.status === "REJECTED") return "rejected";
  if (item.status === "CLOSED") return (item.returnedQty || 0) > 0 ? "returned" : "closed";
  if (item.saleBlockedAt) return "blocked";
  if ((item.availableQty || 0) <= 0) {
    if ((item.returnedQty || 0) > 0) return "returned";
    if ((item.soldQty || 0) > 0) return "sold_out";
    return "out_of_stock";
  }
  if ((item.availableQty || 0) - heldQty <= 0) return "returning";
  return reasons.length ? "unavailable" : "available";
}

export const CATALOG_MAX_PHOTOS = 12;

function urlList(list) {
  const out = [];
  for (const u of list) {
    const s = typeof u === "string" ? u.trim() : "";
    if (s && /^https?:\/\//i.test(s) && !out.includes(s)) out.push(s);
  }
  return out;
}

/** Fotografiile ORIGINALE (inventar + produsul marketplace), fără setările catalogului. */
export function originalImages(item, product) {
  return urlList([item.imageUrlSnapshot, ...(product && Array.isArray(product.images) ? product.images : [])]).slice(0, CATALOG_MAX_PHOTOS);
}

/**
 * Galeria afișată în catalog: galeria editată în Admin (ordonată, prima = principală), altfel
 * fotografia de catalog (vechiul câmp imageUrl) + originalele. Nu modifică nimic în R2 / marketplace.
 */
function itemImages(item, product, catalogItem) {
  const gallery = Array.isArray(catalogItem?.extraImageUrls) ? urlList(catalogItem.extraImageUrls) : [];
  if (gallery.length) return gallery.slice(0, CATALOG_MAX_PHOTOS);
  return urlList([catalogItem?.imageUrl, ...originalImages(item, product)]).slice(0, CATALOG_MAX_PHOTOS);
}

export function originalTitle(item) {
  return item.variantLabel ? `${item.titleSnapshot} – ${item.variantLabel}` : item.titleSnapshot;
}

/** Denumirea / descrierea afișate în catalog (personalizate în Admin sau originale). */
export function presentationText(item, product, catalogItem) {
  const titleOverride = String(catalogItem?.titleOverride || "").trim();
  const descriptionOverride = String(catalogItem?.descriptionOverride || "").trim();
  return {
    title: titleOverride || originalTitle(item),
    // descrierea personalizată e text simplu; cea originală e HTML din marketplace (curățată la afișare)
    descriptionSource: descriptionOverride || product?.description || "",
    titleCustomized: Boolean(titleOverride),
    descriptionCustomized: Boolean(descriptionOverride),
  };
}

export function accessoryNames(item) {
  if (isArtfestOwned(item) || !(Number(item.accessoriesUnitCents) > 0) || !Array.isArray(item.accessories)) return [];
  return item.accessories.map((a) => String(a?.name || "").trim()).filter(Boolean).slice(0, 5);
}

/**
 * Încarcă inventarul și calculează, pentru fiecare linie, eligibilitatea în catalog.
 *   scope "public": doar liniile RECEIVED, cu stoc, neblocate (interogarea minimă);
 *   scope "admin":  toate liniile trimise / recepționate, cu motivul excluderii.
 * Interogări fixe (fără N+1), indiferent de numărul de produse.
 */
export async function loadCatalogData({ db = prisma, now = new Date(), scope = "public", itemIds = null, excludeReservationId = null } = {}) {
  const fair = await findCatalogFair(db);
  if (!fair) return null;
  // admin: și liniile retrase / închise / respinse, ca Admin să vadă ce nu mai e la căsuță (fără DRAFT)
  const where =
    scope === "admin"
      ? { fairId: fair.id, status: { in: ["SUBMITTED", "RECEIVED", "CANCELLED", "CLOSED", "REJECTED"] } }
      : { fairId: fair.id, status: "RECEIVED", availableQty: { gt: 0 }, saleBlockedAt: null };
  if (itemIds) where.id = { in: itemIds };

  const [settings, items, categories, catalogItems, packaging, promos, discounts, held] = await Promise.all([
    db.artfestFairCatalogSettings.findUnique({ where: { fairId: fair.id } }),
    db.artfestFairInventoryItem.findMany({ where, select: ITEM_SELECT, orderBy: { createdAt: "asc" } }),
    db.artfestFairCatalogCategory.findMany({ where: { fairId: fair.id }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
    db.artfestFairCatalogItem.findMany({ where: { fairId: fair.id } }),
    db.artfestFairCatalogPackaging.findMany({ where: { fairId: fair.id }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] }),
    db.artfestFairCatalogPromo.findMany({ where: { fairId: fair.id } }),
    db.artfestFairDiscount.findMany({ where: { fairId: fair.id, status: "ACTIVE" } }),
    heldInPreparingReturns(db, fair.id),
  ]);

  const ids = items.map((i) => i.id);
  const registrationIds = distinctIds(items, "registrationId");
  const vendorIds = distinctIds(items, "vendorId");
  const productIds = distinctIds(items, "productId");
  const [registrations, vendors, products, itemCategories, reserved] = await Promise.all([
    registrationIds.length
      ? db.artfestFairRegistration.findMany({ where: { id: { in: registrationIds } }, select: { id: true, status: true, pricingModel: true } })
      : [],
    vendorIds.length ? db.vendor.findMany({ where: { id: { in: vendorIds } }, select: { id: true, displayName: true } }) : [],
    productIds.length
      ? db.product.findMany({
          where: { id: { in: productIds } },
          select: { id: true, moderationStatus: true, isActive: true, isHidden: true, orderMode: true, images: true, description: true, category: true },
        })
      : [],
    ids.length ? db.artfestFairCatalogItemCategory.findMany({ where: { inventoryItemId: { in: ids } }, select: { categoryId: true, inventoryItemId: true } }) : [],
    ids.length ? reservedQtyByItem(db, fair.id, { excludeReservationId, itemIds: ids, now }) : new Map(),
  ]);

  const regById = new Map(registrations.map((r) => [r.id, r]));
  const vendorName = new Map(vendors.map((v) => [v.id, v.displayName]));
  const productById = new Map(products.map((p) => [p.id, p]));
  const catalogItemById = new Map(catalogItems.map((c) => [c.inventoryItemId, c]));
  const packagingByItem = new Map(packaging.filter((p) => p.inventoryItemId).map((p) => [p.inventoryItemId, p]));
  const categoryIdsByItem = new Map();
  for (const ic of itemCategories) {
    const list = categoryIdsByItem.get(ic.inventoryItemId) || [];
    list.push(ic.categoryId);
    categoryIdsByItem.set(ic.inventoryItemId, list);
  }
  const posFair = { ...fair, salesOpen: true };

  const entries = items.map((item) => {
    const reg = item.registrationId ? regById.get(item.registrationId) : null;
    const product = item.productId ? productById.get(item.productId) : null;
    const heldQty = held.get(item.id) || 0;
    const reasons = saleBlockReasons({
      fair: posFair,
      line: item,
      registrationStatus: reg?.status || null,
      pricingModel: reg?.pricingModel || "COMMISSION",
      product,
      quantity: 1,
      heldQty,
    }).filter((r) => !TOLERATED_REASONS.has(r));
    const base = reasons.length ? null : posLine({ line: item, fair, quantity: 1, discounts, now });
    if (base && !base.ok) reasons.push(base.reason);
    const reservedQty = reserved.get(item.id) || 0;
    const publicAvailable = Math.max(0, (item.availableQty || 0) - heldQty - reservedQty);
    const catalogItem = catalogItemById.get(item.id) || null;
    const isPackaging = packagingByItem.has(item.id);
    let catalogReason = reasons[0] || null;
    if (!catalogReason && catalogItem?.hidden) catalogReason = "hidden";
    if (!catalogReason && isPackaging) catalogReason = "packaging";
    // rezervat integral: rămâne VIZIBIL („Rezervat temporar”), dar nu se mai poate rezerva
    const reservedOut = !catalogReason && publicAvailable <= 0 && reservedQty > 0;
    if (!catalogReason && publicAvailable <= 0 && !reservedOut) catalogReason = "insufficient_stock";
    const availability = availabilityStatus({ item, registration: reg, reasons, heldQty });
    return {
      item,
      product,
      registration: reg,
      availability,
      // participare încheiată, dar produsele sunt încă în custodia Artfest (returul nu s-a făcut)
      stillInCustody: availability === "withdrawn" && item.status === "RECEIVED" && (item.availableQty || 0) > 0,
      heldQty,
      reservedQty,
      publicAvailable,
      reservedOut,
      reasons,
      base: base?.ok ? base : null,
      sellable: reasons.length === 0,
      visible: !catalogReason,
      catalogReason,
      catalogItem,
      categoryIds: categoryIdsByItem.get(item.id) || [],
      creator: isArtfestOwned(item) ? "Artfest" : item.storeNameSnapshot || vendorName.get(item.vendorId) || null,
      vendorName: item.vendorId ? vendorName.get(item.vendorId) || item.storeNameSnapshot || null : "Artfest",
      images: itemImages(item, product, catalogItem),
      ...presentationText(item, product, catalogItem),
      galleryCustomized: Array.isArray(catalogItem?.extraImageUrls) && catalogItem.extraImageUrls.length > 0,
      isPackaging,
    };
  });

  return { fair, settings, entries, categories, catalogItems, packaging, promos, discounts, now };
}

/** Linia cu prețul final (campania aplicabilă, dacă e activă și aprobată). */
export function pricedEntry(data, entry, quantity = 1, { env = process.env } = {}) {
  const { fair, discounts, promos, now } = data;
  const base = quantity === 1 ? entry.base : posLine({ line: entry.item, fair, quantity, discounts, now });
  if (!base?.ok) return null;
  const promo = entry.isPackaging
    ? null
    : pickPromo(promos, { line: entry.item, categoryIds: entry.categoryIds, now, activationApproved: promoActivationApproved({ settings: data.settings, env }) });
  return applyPromoToLine({ base, promo, line: entry.item, fair, quantity, discounts, now });
}

function publicTexts(settings) {
  return {
    heroTitle: settings?.heroTitle || DEFAULT_CATALOG_TEXTS.heroTitle,
    heroMessage: settings?.heroMessage || DEFAULT_CATALOG_TEXTS.heroMessage,
    locationText: settings?.locationText || DEFAULT_CATALOG_TEXTS.locationText,
    periodText: settings?.periodText || DEFAULT_CATALOG_TEXTS.periodText,
    directionsUrl: settings?.directionsUrl || DEFAULT_CATALOG_TEXTS.directionsUrl,
    bannerImageUrl: settings?.bannerImageUrl || null,
  };
}

function publicItem(data, entry, { detail = false } = {}) {
  const priced = pricedEntry(data, entry, 1);
  if (!priced) return null;
  const q = customerQuote(priced);
  const slugById = new Map(data.categories.map((c) => [c.id, c]));
  const cats = entry.categoryIds.map((id) => slugById.get(id)).filter((c) => c && c.isActive).map((c) => c.slug);
  const out = {
    id: entry.item.id,
    title: entry.title,
    creator: entry.creator,
    image: entry.images[0] || null,
    imageCount: entry.images.length,
    priceCents: q.lineTotalCents,
    // prețul de dinaintea reducerii: doar pentru o campanie a catalogului (afișat cu „−X%”)
    listPriceCents: priced.promo ? q.unitListCents : null,
    discountPercent: priced.promo ? priced.promo.percentBps / 100 : null,
    onOffer: Boolean(priced.promo),
    availability: entry.reservedOut ? "reserved" : entry.publicAvailable <= 2 ? "low" : "available",
    // „Rezervat temporar”: vizibil, fără adăugare în coș
    reserved: Boolean(entry.reservedOut),
    maxQty: entry.reservedOut ? 0 : Math.min(entry.publicAvailable, RESERVATION_LIMITS.maxQtyPerProduct),
    categories: cats,
    featured: Boolean(entry.catalogItem?.featured),
    addedAt: (entry.item.receivedAt || entry.item.createdAt)?.toISOString?.() || null,
    includes: accessoryNames(entry.item),
  };
  if (detail) {
    out.images = entry.images;
    out.description = plainDescription(entry.descriptionSource || "", 2000) || null;
  }
  return out;
}

function publicPackaging(data) {
  const byItem = new Map(data.entries.map((e) => [e.item.id, e]));
  return data.packaging
    .filter((p) => p.isActive && p.inventoryItemId)
    .map((p) => {
      const e = byItem.get(p.inventoryItemId);
      // doar produse Artfest - stoc propriu, vandabile, cu stoc
      if (!e || !isArtfestOwned(e.item) || !e.sellable || e.publicAvailable <= 0) return null;
      const priced = pricedEntry(data, e, 1);
      if (!priced) return null;
      return {
        id: p.id,
        kind: p.kind,
        name: p.name,
        description: p.description || null,
        image: p.imageUrl || e.images[0] || null,
        priceCents: customerQuote(priced).lineTotalCents,
        availability: e.publicAvailable <= 3 ? "low" : "available",
        maxQty: Math.min(e.publicAvailable, RESERVATION_LIMITS.maxQtyPerPackaging),
      };
    })
    .filter(Boolean);
}

/** Proiecția publică (fără date financiare interne / personale). */
export function buildPublicCatalog(data, { now = new Date() } = {}) {
  const { fair, settings } = data;
  const visible = data.entries.filter((e) => e.visible);
  const items = visible.map((e) => publicItem(data, e)).filter(Boolean);
  const counts = new Map();
  // fotografia reprezentativă: a unui produs real din categorie (întâi cele recomandate)
  const cover = new Map();
  for (const it of items) {
    for (const slug of it.categories) {
      counts.set(slug, (counts.get(slug) || 0) + 1);
      if (it.image && (!cover.has(slug) || (it.featured && !cover.get(slug).featured))) cover.set(slug, { image: it.image, featured: it.featured });
    }
  }
  // categoriile goale NU se afișează public
  const categories = data.categories
    .filter((c) => c.isActive && counts.get(c.slug))
    .map((c) => ({
      slug: c.slug,
      name: c.name,
      kind: c.kind,
      imageUrl: c.imageUrl || null,
      image: c.imageUrl || cover.get(c.slug)?.image || null,
      count: counts.get(c.slug),
    }));
  const closeAt = reservationsCloseAt(settings, fair);
  const open = reservationsOpen(settings, fair, now);
  return {
    enabled: Boolean(settings?.catalogEnabled),
    fair: { title: fair.title, city: fair.city || null, endsAt: fair.endsAt || null, ended: Boolean(fair.endsAt && now >= new Date(fair.endsAt)) },
    texts: publicTexts(settings),
    reservations: {
      enabled: open,
      closeAt,
      firstPickupDate: bucharestDate(now),
      lastPickupDate: closeAt ? bucharestDate(new Date(closeAt)) : null,
      pickupSlots: settings?.pickupSlots || [],
      paymentMethods: [...PUBLIC_PAYMENT_METHODS],
      limits: { maxProductLines: RESERVATION_LIMITS.maxProductLines, maxQtyPerProduct: RESERVATION_LIMITS.maxQtyPerProduct },
    },
    categories,
    packaging: open ? publicPackaging(data) : [],
    items,
    hasOffers: items.some((i) => i.onOffer),
    generatedAt: now.toISOString(),
  };
}

/* ===================== cache (max 60 s, single-flight) ===================== */

// Vânzările POS, retururile și retragerile modifică liniile de inventar (updatedAt) fără să cunoască
// catalogul: în loc să modificăm POS-ul, comparăm o „versiune” ieftină a datelor (max. o dată la 5 s).
export const CATALOG_VERSION_CHECK_MS = 5000;
const cache = { value: null, at: 0, promise: null, version: null, checkedAt: 0, checking: null };

export function invalidateCatalogCache() {
  cache.value = null;
  cache.at = 0;
  cache.version = null;
}

/** Amprenta datelor care influențează disponibilitatea (agregări indexate pe fairId). */
export async function catalogDataVersion(db, fairId) {
  const [inv, ret, reg] = await Promise.all([
    db.artfestFairInventoryItem.aggregate({ where: { fairId }, _max: { updatedAt: true }, _count: { _all: true } }),
    db.artfestFairReturn.aggregate({ where: { fairId }, _max: { updatedAt: true }, _count: { _all: true } }),
    // înscrierea nu are updatedAt: aprobarea / retragerea / anularea au propriile momente
    db.artfestFairRegistration.aggregate({ where: { fairId }, _max: { reviewedAt: true, withdrawnAt: true, cancelledAt: true }, _count: { _all: true } }),
  ]);
  const t = (d) => (d ? new Date(d).getTime() : 0);
  const part = (a) => `${t(a?._max?.updatedAt)}.${a?._count?._all || 0}`;
  const regPart = `${t(reg?._max?.reviewedAt)}.${t(reg?._max?.withdrawnAt)}.${t(reg?._max?.cancelledAt)}.${reg?._count?._all || 0}`;
  return `${part(inv)}:${part(ret)}:${regPart}`;
}

async function cacheStillCurrent(db) {
  if (Date.now() - cache.checkedAt < CATALOG_VERSION_CHECK_MS) return true;
  const fairId = cache.value?.data?.fair?.id;
  if (!fairId || !cache.version) return true;
  if (!cache.checking) {
    cache.checking = catalogDataVersion(db, fairId)
      .then((v) => {
        cache.checkedAt = Date.now();
        return v === cache.version;
      })
      // verificarea eșuată nu blochează catalogul: se servește versiunea din cache (max. TTL)
      .catch(() => true)
      .finally(() => {
        cache.checking = null;
      });
  }
  return cache.checking;
}

export async function getPublicCatalog({ db = prisma, now = new Date(), ttlMs = CATALOG_CACHE_TTL_MS } = {}) {
  if (cache.value && Date.now() - cache.at < ttlMs && (await cacheStillCurrent(db))) return cache.value;
  if (cache.promise) return cache.promise;
  cache.promise = (async () => {
    try {
      const fair = cache.value?.data?.fair || (await findCatalogFair(db));
      // versiunea se citește ÎNAINTE de date: o modificare simultană declanșează o nouă reconstruire
      const version = fair ? await catalogDataVersion(db, fair.id).catch(() => null) : null;
      const data = await loadCatalogData({ db, now, scope: "public" });
      const value = data ? { data, catalog: buildPublicCatalog(data, { now }) } : { data: null, catalog: null };
      cache.value = value;
      cache.at = Date.now();
      cache.version = version;
      cache.checkedAt = Date.now();
      return value;
    } catch (error) {
      // o eroare de reconstruire nu golește catalogul: se servește ultima versiune bună
      if (cache.value) return cache.value;
      throw error;
    } finally {
      cache.promise = null;
    }
  })();
  return cache.promise;
}

/** Detaliile unui produs vizibil (din același snapshot ca lista). */
export function publicItemDetail(snapshot, id) {
  if (!snapshot?.data) return null;
  const entry = snapshot.data.entries.find((e) => e.item.id === id && e.visible);
  return entry ? publicItem(snapshot.data, entry, { detail: true }) : null;
}

/** Căutare fără diacritice / majuscule (titlu + creator) - aceeași normalizare ca POS. */
export function matchesSearch(item, q) {
  const term = foldSearchText(q);
  if (!term) return true;
  const hay = foldSearchText(`${item.title} ${item.creator || ""}`);
  return term.split(" ").every((t) => hay.includes(t));
}

/* ===================== cotația coșului (direct din DB, fără cache) ===================== */

function parseQtyList(raw, max, maxQty, kind) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw Object.assign(new Error("invalid_cart"), { status: 400, code: "invalid_cart" });
  const merged = new Map();
  for (const r of raw) {
    const id = String(r?.id || "").trim();
    const qty = Number(r?.quantity);
    if (!id || id.length > 64 || !/^[A-Za-z0-9_-]+$/.test(id)) throw Object.assign(new Error("invalid_cart"), { status: 400, code: "invalid_cart" });
    if (!Number.isInteger(qty) || qty < 1 || qty > maxQty) {
      throw Object.assign(new Error("invalid_quantity"), { status: 400, code: "invalid_quantity", kind, id });
    }
    merged.set(id, Math.min(maxQty, (merged.get(id) || 0) + qty));
  }
  if (merged.size > max) throw Object.assign(new Error("cart_too_large"), { status: 400, code: "cart_too_large", kind });
  return [...merged.entries()].map(([id, quantity]) => ({ id, quantity }));
}

export function parseCartInput(body = {}) {
  const items = parseQtyList(body.items, RESERVATION_LIMITS.maxProductLines, RESERVATION_LIMITS.maxQtyPerProduct, "item");
  const packaging = parseQtyList(body.packaging, RESERVATION_LIMITS.maxPackagingLines, RESERVATION_LIMITS.maxQtyPerPackaging, "packaging");
  return { items, packaging };
}

/**
 * Cotația serverului pentru un coș (prețuri + disponibilitate verificate în DB, fără cache).
 * Întoarce liniile valide, problemele (indisponibil / cantitate redusă) și totalurile, în bani întregi.
 */
export async function quoteCart({ db = prisma, now = new Date(), cart, excludeReservationId = null, data: preloaded = null }) {
  const packagingRows = cart.packaging.length
    ? await db.artfestFairCatalogPackaging.findMany({ where: { id: { in: cart.packaging.map((p) => p.id) } } })
    : [];
  const packagingById = new Map(packagingRows.map((p) => [p.id, p]));
  const itemIds = [...new Set([...cart.items.map((i) => i.id), ...packagingRows.map((p) => p.inventoryItemId).filter(Boolean)])];
  const data = preloaded || (itemIds.length ? await loadCatalogData({ db, now, scope: "public", itemIds, excludeReservationId }) : await loadCatalogData({ db, now, scope: "public", itemIds: [] }));
  if (!data) return { ok: false, problems: [{ kind: "fair", reason: "fair_missing" }], lines: [], totals: emptyTotals() };
  const byItem = new Map(data.entries.map((e) => [e.item.id, e]));
  const lines = [];
  const problems = [];

  for (const { id, quantity } of cart.items) {
    const e = byItem.get(id);
    if (!e || !e.visible) {
      problems.push({ kind: "item", id, reason: "unavailable", available: 0, title: e?.title || null });
      continue;
    }
    if (e.reservedOut || e.publicAvailable <= 0) {
      problems.push({ kind: "item", id, reason: "reserved", requested: quantity, available: 0, title: e.title });
      continue;
    }
    const qty = Math.min(quantity, e.publicAvailable);
    if (qty < quantity) problems.push({ kind: "item", id, reason: "insufficient_stock", requested: quantity, available: e.publicAvailable, title: e.title });
    const priced = pricedEntry(data, e, qty);
    if (!priced) {
      problems.push({ kind: "item", id, reason: "unavailable", available: 0, title: e.title });
      continue;
    }
    const q = customerQuote(priced);
    lines.push({
      kind: "PRODUCT",
      id,
      inventoryItemId: id,
      title: e.title,
      creator: e.creator,
      image: e.images[0] || null,
      quantity: qty,
      ...q,
      promoId: priced.promo?.id || null,
      promoBps: priced.promo?.percentBps || null,
      promoFunding: priced.promo?.funding || null,
      posInput: priced.posInput,
      available: e.publicAvailable,
      includes: accessoryNames(e.item),
    });
  }

  for (const { id, quantity } of cart.packaging) {
    const p = packagingById.get(id);
    const e = p?.inventoryItemId ? byItem.get(p.inventoryItemId) : null;
    if (!p || !p.isActive || !e || !isArtfestOwned(e.item) || !e.sellable || e.publicAvailable <= 0) {
      problems.push({ kind: "packaging", id, reason: "unavailable", available: 0, title: p?.name || null });
      continue;
    }
    const qty = Math.min(quantity, e.publicAvailable);
    if (qty < quantity) problems.push({ kind: "packaging", id, reason: "insufficient_stock", requested: quantity, available: e.publicAvailable, title: p.name });
    const priced = pricedEntry(data, e, qty);
    if (!priced) {
      problems.push({ kind: "packaging", id, reason: "unavailable", available: 0, title: p.name });
      continue;
    }
    const q = customerQuote(priced);
    lines.push({
      kind: "PACKAGING",
      id,
      packagingId: id,
      packagingKind: p.kind,
      inventoryItemId: e.item.id,
      title: p.name,
      creator: "Artfest",
      image: p.imageUrl || e.images[0] || null,
      quantity: qty,
      ...q,
      promoId: null,
      promoBps: null,
      promoFunding: null,
      posInput: priced.posInput,
      available: e.publicAvailable,
    });
  }

  const totals = totalsOf(lines);
  return { ok: problems.length === 0, problems, lines, totals, quoteHash: quoteHashOf(lines, totals), data };
}

function emptyTotals() {
  return { productsListCents: 0, productsDiscountCents: 0, productsCents: 0, bagsCents: 0, wrapCents: 0, savingsCents: 0, totalCents: 0, itemCount: 0 };
}

/** Totalurile: reducerile produselor NU se aplică ambalajelor. */
export function totalsOf(lines) {
  const t = emptyTotals();
  for (const l of lines) {
    if (l.kind === "PRODUCT") {
      t.productsListCents += l.lineListCents;
      t.productsDiscountCents += l.lineDiscountCents;
      t.productsCents += l.lineTotalCents;
      t.itemCount += l.quantity;
    } else if (l.packagingKind === "WRAP") t.wrapCents += l.lineTotalCents;
    else t.bagsCents += l.lineTotalCents;
  }
  t.savingsCents = t.productsDiscountCents;
  t.totalCents = t.productsCents + t.bagsCents + t.wrapCents;
  return t;
}

export function quoteHashOf(lines, totals) {
  const canon = lines
    .map((l) => [l.kind, l.id, l.quantity, l.unitListCents, l.lineDiscountCents, l.lineTotalCents])
    .sort((a, b) => (`${a[0]}:${a[1]}` < `${b[0]}:${b[1]}` ? -1 : 1));
  return sha256(JSON.stringify({ canon, total: totals.totalCents }));
}

/** Răspunsul public al cotației (fără posInput / date interne). */
export function publicQuote(quote) {
  return {
    ok: quote.ok,
    problems: quote.problems,
    lines: quote.lines.map(({ posInput, inventoryItemId, ...rest }) => {
      void posInput;
      void inventoryItemId;
      return rest;
    }),
    totals: quote.totals,
    quoteHash: quote.quoteHash,
  };
}
