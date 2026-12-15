// backend/src/services/fairCatalogAdminService.js
//
// Administrarea catalogului public al târgului (doar Admin). Scrie EXCLUSIV în tabelele catalogului
// (setări, categorii, legături produs-categorie, recomandat / ascuns, ambalaje, campanii). Nu modifică
// inventarul, prețurile, comisioanele, vânzările sau deconturile.

import bwipjs from "bwip-js";
import { prisma } from "../db.js";
import {
  CATALOG_PUBLIC_PATH,
  DEFAULT_CATALOG_CATEGORIES,
  DEFAULT_CATALOG_PACKAGING,
  DEFAULT_CATALOG_TEXTS,
  PROMO_BPS,
  RESERVATION_PICKUP_HOURS,
  missingDefaultRecipients,
  promoActivationApproved,
  promoKillSwitchOn,
  suggestedCategorySlugs,
} from "../config/artfestFairCatalog.js";
import {
  buildPublicCatalog,
  findCatalogFair,
  CATALOG_MAX_PHOTOS,
  invalidateCatalogCache,
  loadCatalogData,
  originalImages,
  originalTitle,
  pricedEntry,
  reservationsCloseAt,
} from "./fairCatalogService.js";
import { applyPromoToLine, financialBreakdown, promoMatches } from "./fairCatalogPricing.js";
import { CatalogError } from "./fairReservationService.js";
import { cleanText, plainDescription, slugify } from "../lib/fairCatalogFormat.js";
import { isArtfestOwned } from "../lib/artfestFairOwner.js";
import { aiRowView, aiSkipReason, inputHashOf, itemAiInput, loadAiSuggestions, packagingHint } from "./fairCatalogAiService.js";

async function requireFair(db) {
  const fair = await findCatalogFair(db);
  if (!fair) throw new CatalogError(409, "fair_missing", "Târgul nu este configurat.");
  return fair;
}

/**
 * Setările catalogului. La prima instalare (rând lipsă): setări OPRITE + textele, categoriile și
 * ambalajele inițiale (ambalajele inactive, nelegate de inventar). Idempotent.
 */
export async function ensureCatalogSetup({ db = prisma, adminId = null } = {}) {
  const fair = await requireFair(db);
  const existing = await db.artfestFairCatalogSettings.findUnique({ where: { fairId: fair.id } });
  if (existing) {
    await ensureDefaultRecipients(db, fair.id);
    return { fair, settings: existing, created: false };
  }
  const settings = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`artfest-fair-catalog-setup:${fair.id}`}))`;
    const again = await tx.artfestFairCatalogSettings.findUnique({ where: { fairId: fair.id } });
    if (again) return again;
    const created = await tx.artfestFairCatalogSettings.create({
      data: {
        fairId: fair.id,
        catalogEnabled: false,
        reservationsEnabled: false,
        heroTitle: DEFAULT_CATALOG_TEXTS.heroTitle,
        heroMessage: DEFAULT_CATALOG_TEXTS.heroMessage,
        locationText: DEFAULT_CATALOG_TEXTS.locationText,
        periodText: DEFAULT_CATALOG_TEXTS.periodText,
        directionsUrl: DEFAULT_CATALOG_TEXTS.directionsUrl,
        pickupHours: RESERVATION_PICKUP_HOURS.default,
        updatedById: adminId,
      },
    });
    const existingSlugs = new Set((await tx.artfestFairCatalogCategory.findMany({ where: { fairId: fair.id }, select: { slug: true } })).map((c) => c.slug));
    const cats = DEFAULT_CATALOG_CATEGORIES.filter((c) => !existingSlugs.has(c.slug)).map((c, i) => ({ fairId: fair.id, kind: c.kind, slug: c.slug, name: c.name, sortOrder: (i + 1) * 10 }));
    if (cats.length) await tx.artfestFairCatalogCategory.createMany({ data: cats });
    const pkgCount = await tx.artfestFairCatalogPackaging.count({ where: { fairId: fair.id } });
    if (!pkgCount) {
      await tx.artfestFairCatalogPackaging.createMany({
        data: DEFAULT_CATALOG_PACKAGING.map((p, i) => ({ fairId: fair.id, ...p, sortOrder: (i + 1) * 10, isActive: false })),
      });
    }
    return created;
  });
  return { fair, settings, created: true };
}

/** Destinatarii impliciți adăugați după instalare (o singură dată; skipDuplicates = sigur la cereri simultane). */
async function ensureDefaultRecipients(db, fairId) {
  const existing = await db.artfestFairCatalogCategory.findMany({ where: { fairId }, select: { slug: true, sortOrder: true } });
  const missing = missingDefaultRecipients(existing);
  if (!missing.length) return 0;
  const r = await db.artfestFairCatalogCategory.createMany({ data: missing.map((c) => ({ fairId, ...c })), skipDuplicates: true });
  invalidateCatalogCache();
  return r?.count || 0;
}

function appUrl(env = process.env) {
  return String(env.APP_URL || "https://www.artfest.ro").replace(/\/+$/, "");
}

export function publicCatalogUrl(env = process.env) {
  return `${appUrl(env)}${CATALOG_PUBLIC_PATH}`;
}

function settingsView(settings, fair, now = new Date()) {
  const closeAt = reservationsCloseAt(settings, fair);
  return {
    catalogEnabled: settings.catalogEnabled,
    reservationsEnabled: settings.reservationsEnabled,
    heroTitle: settings.heroTitle || "",
    heroMessage: settings.heroMessage || "",
    bannerImageUrl: settings.bannerImageUrl || "",
    locationText: settings.locationText || "",
    periodText: settings.periodText || "",
    directionsUrl: settings.directionsUrl || "",
    pickupHours: settings.pickupHours,
    reservationsCloseAt: settings.reservationsCloseAt,
    effectiveCloseAt: closeAt,
    fairEndsAt: fair.endsAt,
    reservationsOpenNow: Boolean(settings.catalogEnabled && settings.reservationsEnabled && closeAt && now < new Date(closeAt)),
    pickupSlots: settings.pickupSlots || [],
    updatedAt: settings.updatedAt,
  };
}

export async function getCatalogAdmin({ db = prisma, adminId = null, now = new Date(), env = process.env } = {}) {
  const { fair, settings } = await ensureCatalogSetup({ db, adminId });
  return {
    settings: settingsView(settings, fair, now),
    publicUrl: publicCatalogUrl(env),
    promoActivationApproved: promoActivationApproved({ settings, env }),
    promoApproval: promoApprovalView(settings, env),
    notifyEmailConfigured: Boolean(String(env.FAIR_RESERVATION_NOTIFY_EMAIL || "").trim()),
    fair: { title: fair.title, endsAt: fair.endsAt, salesOpen: fair.salesOpen },
  };
}

const URL_OR_EMPTY = (v) => {
  const s = cleanText(v, 1000);
  if (!s) return null;
  if (!/^https:\/\/[^\s]+$/i.test(s)) return undefined;
  return s;
};

export async function updateCatalogSettings({ body = {}, adminId, db = prisma, now = new Date(), env = process.env }) {
  const { fair, settings } = await ensureCatalogSetup({ db, adminId });
  const data = {};
  const fields = {};
  const bool = (k) => {
    if (body[k] !== undefined) data[k] = body[k] === true;
  };
  bool("catalogEnabled");
  bool("reservationsEnabled");
  const text = (k, max) => {
    if (body[k] !== undefined) data[k] = cleanText(body[k], max) || null;
  };
  text("heroTitle", 160);
  text("heroMessage", 300);
  text("locationText", 200);
  text("periodText", 160);
  for (const k of ["bannerImageUrl", "directionsUrl"]) {
    if (body[k] !== undefined) {
      const v = URL_OR_EMPTY(body[k]);
      if (v === undefined) fields[k] = "Adresă https:// invalidă.";
      else data[k] = v;
    }
  }
  if (body.pickupHours !== undefined) {
    const h = Number(body.pickupHours);
    if (!Number.isInteger(h) || h < RESERVATION_PICKUP_HOURS.min || h > RESERVATION_PICKUP_HOURS.max) fields.pickupHours = `Între ${RESERVATION_PICKUP_HOURS.min} și ${RESERVATION_PICKUP_HOURS.max} ore.`;
    else data.pickupHours = h;
  }
  if (body.reservationsCloseAt !== undefined) {
    if (body.reservationsCloseAt === null || body.reservationsCloseAt === "") data.reservationsCloseAt = null;
    else {
      const d = new Date(body.reservationsCloseAt);
      if (Number.isNaN(d.getTime())) fields.reservationsCloseAt = "Dată invalidă.";
      else if (fair.endsAt && d > new Date(fair.endsAt)) fields.reservationsCloseAt = "Nu poate depăși încheierea târgului.";
      else data.reservationsCloseAt = d;
    }
  }
  if (body.pickupSlots !== undefined) {
    if (!Array.isArray(body.pickupSlots)) fields.pickupSlots = "Listă invalidă.";
    else data.pickupSlots = [...new Set(body.pickupSlots.map((s) => cleanText(s, 40)).filter(Boolean))].slice(0, 12);
  }
  const next = { ...settings, ...data };
  if (next.reservationsEnabled && !reservationsCloseAt(next, fair)) {
    fields.reservationsCloseAt = "Setează data și ora până la care se primesc rezervări (târgul nu are dată de încheiere).";
  }
  if (next.reservationsEnabled && !next.catalogEnabled) fields.reservationsEnabled = "Activează întâi catalogul.";
  if (Object.keys(fields).length) throw new CatalogError(400, "invalid_fields", "Verifică setările.", { fields });
  const updated = await db.artfestFairCatalogSettings.update({ where: { fairId: fair.id }, data: { ...data, updatedById: adminId || null } });
  invalidateCatalogCache();
  return { settings: settingsView(updated, fair, now), publicUrl: publicCatalogUrl(env) };
}

/* ===================== categorii ===================== */

export async function listCategories({ db = prisma }) {
  const fair = await requireFair(db);
  if (await db.artfestFairCatalogSettings.count({ where: { fairId: fair.id } })) await ensureDefaultRecipients(db, fair.id);
  const [cats, counts] = await Promise.all([
    db.artfestFairCatalogCategory.findMany({ where: { fairId: fair.id }, orderBy: [{ kind: "asc" }, { sortOrder: "asc" }, { name: "asc" }] }),
    db.artfestFairCatalogItemCategory.groupBy({ by: ["categoryId"], where: { category: { fairId: fair.id } }, _count: { _all: true } }),
  ]);
  const byId = new Map(counts.map((c) => [c.categoryId, c._count._all]));
  return { categories: cats.map((c) => ({ ...c, itemCount: byId.get(c.id) || 0 })) };
}

function categoryInput(body, { partial = false } = {}) {
  const out = {};
  const fields = {};
  if (!partial || body.name !== undefined) {
    const name = cleanText(body.name, 80);
    if (name.length < 2) fields.name = "Denumirea are minimum 2 caractere.";
    else out.name = name;
  }
  if (!partial || body.kind !== undefined) {
    const kind = String(body.kind || "CATEGORY");
    if (!["CATEGORY", "RECIPIENT"].includes(kind)) fields.kind = "Tip invalid.";
    else out.kind = kind;
  }
  if (body.isActive !== undefined) out.isActive = body.isActive === true;
  if (body.sortOrder !== undefined) {
    const n = Number(body.sortOrder);
    if (!Number.isInteger(n) || Math.abs(n) > 100000) fields.sortOrder = "Ordine invalidă.";
    else out.sortOrder = n;
  }
  if (body.imageUrl !== undefined) {
    const v = URL_OR_EMPTY(body.imageUrl);
    if (v === undefined) fields.imageUrl = "Adresă https:// invalidă.";
    else out.imageUrl = v;
  }
  if (Object.keys(fields).length) throw new CatalogError(400, "invalid_fields", "Verifică datele categoriei.", { fields });
  return out;
}

export async function createCategory({ body = {}, db = prisma }) {
  const fair = await requireFair(db);
  const data = categoryInput(body);
  let slug = slugify(body.slug || data.name) || "categorie";
  const taken = new Set((await db.artfestFairCatalogCategory.findMany({ where: { fairId: fair.id }, select: { slug: true } })).map((c) => c.slug));
  let i = 2;
  const base = slug;
  while (taken.has(slug)) slug = `${base}-${i++}`.slice(0, 80);
  if (data.sortOrder === undefined) {
    const last = await db.artfestFairCatalogCategory.findFirst({ where: { fairId: fair.id, kind: data.kind }, orderBy: { sortOrder: "desc" }, select: { sortOrder: true } });
    data.sortOrder = (last?.sortOrder || 0) + 10;
  }
  const category = await db.artfestFairCatalogCategory.create({ data: { fairId: fair.id, slug, ...data } });
  invalidateCatalogCache();
  return { category };
}

async function ownCategory(db, fairId, id) {
  const c = await db.artfestFairCatalogCategory.findFirst({ where: { id: String(id || ""), fairId } });
  if (!c) throw new CatalogError(404, "not_found", "Categoria nu există.");
  return c;
}

export async function updateCategory({ id, body = {}, db = prisma }) {
  const fair = await requireFair(db);
  await ownCategory(db, fair.id, id);
  const data = categoryInput(body, { partial: true });
  const category = await db.artfestFairCatalogCategory.update({ where: { id }, data });
  invalidateCatalogCache();
  return { category };
}

export async function reorderCategories({ body = {}, db = prisma }) {
  const fair = await requireFair(db);
  const ids = Array.isArray(body.ids) ? body.ids.map(String) : null;
  if (!ids || !ids.length || ids.length > 200) throw new CatalogError(400, "invalid_order", "Ordine invalidă.");
  const own = await db.artfestFairCatalogCategory.findMany({ where: { fairId: fair.id, id: { in: ids } }, select: { id: true } });
  if (own.length !== new Set(ids).size) throw new CatalogError(400, "invalid_order", "Ordine invalidă.");
  await db.$transaction(ids.map((id, i) => db.artfestFairCatalogCategory.update({ where: { id }, data: { sortOrder: (i + 1) * 10 } })));
  invalidateCatalogCache();
  return listCategories({ db });
}

/* ===================== produse (inventar, doar citire) + metadate catalog ===================== */

const REASON_LABELS = {
  registration_inactive: "Participare inactivă (retrasă / anulată / neaprobată)",
  not_received: "Nerecepționat",
  sale_blocked: "Blocat de la vânzare",
  product_not_approved: "Produs neaprobat",
  product_inactive: "Produs inactiv",
  product_hidden: "Produs ascuns",
  product_quote_only: "Doar la cerere de ofertă",
  product_missing: "Produsul online nu mai există",
  final_price_missing: "Lipsește prețul final",
  insufficient_stock: "Epuizat",
  price_missing: "Fără preț valid",
  price_below_accessories: "Preț sub accesorii",
  hidden: "Ascuns din catalog",
  packaging: "Folosit ca ambalaj",
  reserved: "Integral rezervat",
  other_fair: "Alt târg",
};

// starea fizică (derivată din inventar + regulile POS); doar informativ, nu schimbă nimic
export const AVAILABILITY_LABELS = {
  available: "Disponibil la căsuță",
  sold_out: "Vândut integral",
  returned: "Returnat vânzătorului",
  returning: "În retur (pregătit)",
  withdrawn: "Retras de la târg",
  not_received: "Nerecepționat",
  rejected: "Respins la recepție",
  blocked: "Blocat la vânzare",
  out_of_stock: "Fără stoc",
  closed: "Închis",
  unavailable: "Indisponibil la vânzare",
};
// grupuri pentru filtre: „nu mai e la căsuță” = tot ce a plecat fizic sau nu se mai vinde
const NOT_AT_BOOTH = new Set(["sold_out", "returned", "returning", "withdrawn", "out_of_stock", "closed", "blocked", "rejected"]);
const AVAILABILITY_FILTERS = {
  available: (r) => r.availability === "available",
  sold_out: (r) => r.availability === "sold_out",
  withdrawn: (r) => r.availability === "withdrawn",
  returned: (r) => r.availability === "returned" || r.availability === "returning",
  not_received: (r) => r.availability === "not_received",
  not_at_booth: (r) => NOT_AT_BOOTH.has(r.availability),
  in_custody: (r) => r.stillInCustody,
};

// produs nou (fără analiză), modificat după analiză (denumire / descriere / fotografie / preț) sau analiză eșuată;
// DOAR produsele eligibile (disponibile, neascunse, fără ambalaje): restul nu consumă bani
const needsAi = (r) => r.aiEligible && (!r.ai || r.ai.stale || r.ai.status === "FAILED");

export async function listCatalogItems({ db = prisma, now = new Date(), filter = "all", q = "", vendor = "", env = process.env } = {}) {
  const data = await loadCatalogData({ db, now, scope: "admin" });
  if (!data) throw new CatalogError(409, "fair_missing", "Târgul nu este configurat.");
  const catById = new Map(data.categories.map((c) => [c.id, c]));
  const slugToCat = new Map(data.categories.map((c) => [c.slug, c]));
  const term = String(q || "").trim().toLowerCase();
  const vendorKey = String(vendor || "").trim();
  // sugestiile AI salvate (tabel lipsă = migrare neaplicată -> lista funcționează fără ele)
  const aiRows = await loadAiSuggestions(db, data.fair.id);
  const rows = data.entries.map((e) => {
    const aiRow = aiRows?.get(e.item.id) || null;
    const priced = e.base ? pricedEntry(data, e, 1, { env }) : null;
    const assigned = e.categoryIds.map((id) => catById.get(id)).filter(Boolean);
    const suggested = suggestedCategorySlugs(e.product?.category)
      .map((s) => slugToCat.get(s))
      .filter((c) => c && !e.categoryIds.includes(c.id));
    return {
      id: e.item.id,
      title: e.title,
      originalTitle: originalTitle(e.item),
      customized: Boolean(e.titleCustomized || e.descriptionCustomized || e.galleryCustomized),
      creator: e.creator,
      owner: isArtfestOwned(e.item) ? "ARTFEST" : "VENDOR",
      vendorId: e.item.vendorId,
      vendorKey: isArtfestOwned(e.item) ? "ARTFEST" : e.item.vendorId || "",
      vendorName: e.vendorName,
      code: e.item.barcode || null,
      inventoryStatus: e.item.status,
      availability: e.availability,
      availabilityLabel: AVAILABILITY_LABELS[e.availability] || e.availability,
      stillInCustody: e.stillInCustody,
      soldQty: e.item.soldQty || 0,
      returnedQty: e.item.returnedQty || 0,
      heldQty: e.heldQty,
      aiEligible: !aiSkipReason(e),
      manual: !e.item.productId,
      productId: e.item.productId,
      marketplaceCategory: e.product?.category || null,
      status: e.item.status,
      availableQty: e.item.availableQty,
      publicAvailable: e.publicAvailable,
      reservedQty: e.reservedQty,
      // vizibil, dar rezervat integral („Rezervat temporar” în catalog)
      reservedOut: Boolean(e.reservedOut),
      image: e.images[0] || null,
      imageCount: e.images.length,
      hasPhoto: e.images.length > 0,
      catalogImageUrl: e.catalogItem?.imageUrl || null,
      featured: Boolean(e.catalogItem?.featured),
      hidden: Boolean(e.catalogItem?.hidden),
      visible: e.visible,
      reason: e.catalogReason,
      reasonLabel: e.catalogReason ? REASON_LABELS[e.catalogReason] || e.catalogReason : null,
      priceCents: priced ? priced.c.lineGrossCents : null,
      categories: assigned.map((c) => ({ id: c.id, name: c.name, kind: c.kind })),
      suggestions: suggested.map((c) => ({ id: c.id, name: c.name, kind: c.kind })),
      isPackaging: e.isPackaging,
      hasRecipient: assigned.some((c) => c.kind === "RECIPIENT"),
      // posibil accesoriu de ambalare, încă nelegat în „Ambalaje”: doar semnalat pentru verificare manuală
      possiblePackaging: !e.isPackaging && (packagingHint(e.item.titleSnapshot) || Boolean(aiRow && Array.isArray(aiRow.details) === false && aiRow.details?.flags?.packaging)),
      ai: aiRow ? aiRowView(aiRow, { catById, assignedIds: e.categoryIds, currentHash: inputHashOf(itemAiInput(data, e, { env })) }) : null,
    };
  });
  const filtered = rows.filter((r) => {
    if (term && !`${r.title} ${r.originalTitle} ${r.creator || ""} ${r.code || ""}`.toLowerCase().includes(term)) return false;
    if (vendorKey && r.vendorKey !== vendorKey) return false;
    if (AVAILABILITY_FILTERS[filter]) return AVAILABILITY_FILTERS[filter](r);
    switch (filter) {
      case "visible":
        return r.visible;
      case "missing_photo":
        return !r.hasPhoto;
      case "uncategorized":
        return r.visible && !r.categories.length;
      case "suggestions":
        return r.suggestions.length > 0;
      case "no_recipient":
        return !r.isPackaging && !r.hasRecipient;
      case "no_recipient_ai":
        return r.aiEligible && !r.hasRecipient;
      case "ai_pending":
        return r.ai?.status === "PENDING";
      case "ai_needed":
        return needsAi(r);
      case "possible_packaging":
        return r.possiblePackaging;
      case "featured":
        return r.featured;
      case "hidden":
        return r.hidden;
      case "excluded":
        return !r.visible;
      default:
        return true;
    }
  });
  const summary = {
    total: rows.length,
    visible: rows.filter((r) => r.visible).length,
    missingPhoto: rows.filter((r) => !r.hasPhoto).length,
    missingPhotoVisible: rows.filter((r) => !r.hasPhoto && r.visible).length,
    uncategorized: rows.filter((r) => r.visible && !r.categories.length).length,
    withSuggestions: rows.filter((r) => r.suggestions.length).length,
    noRecipient: rows.filter((r) => !r.isPackaging && !r.hasRecipient).length,
    noRecipientAi: rows.filter((r) => r.aiEligible && !r.hasRecipient).length,
    hidden: rows.filter((r) => r.hidden).length,
    byAvailability: Object.fromEntries(Object.keys(AVAILABILITY_FILTERS).map((k) => [k, rows.filter(AVAILABILITY_FILTERS[k]).length])),
    aiPending: rows.filter((r) => r.ai?.status === "PENDING").length,
    aiNeeded: aiRows ? rows.filter(needsAi).length : 0,
    possiblePackaging: rows.filter((r) => r.possiblePackaging).length,
  };
  // vânzătorii (pentru filtru / „ascunde tot”), inclusiv numărul de produse încă în custodie după retragere
  const vendorMap = new Map();
  for (const r of rows) {
    const v = vendorMap.get(r.vendorKey) || { key: r.vendorKey, name: r.vendorKey === "ARTFEST" ? "Artfest (stoc propriu)" : r.vendorName || r.creator || "—", total: 0, visible: 0, hidden: 0, withdrawn: 0, inCustody: 0 };
    v.total += 1;
    if (r.visible) v.visible += 1;
    if (r.hidden) v.hidden += 1;
    if (r.availability === "withdrawn") v.withdrawn += 1;
    if (r.stillInCustody) v.inCustody += 1;
    vendorMap.set(r.vendorKey, v);
  }
  const vendors = [...vendorMap.values()].sort((a, b) => a.name.localeCompare(b.name, "ro"));
  return { items: filtered, summary, vendors, aiReady: aiRows !== null };
}

async function fairItems(db, fairId, ids) {
  const list = [...new Set((ids || []).map(String))];
  if (!list.length || list.length > 500) throw new CatalogError(400, "invalid_items", "Selectează între 1 și 500 de produse.");
  const rows = await db.artfestFairInventoryItem.findMany({ where: { id: { in: list }, fairId }, select: { id: true } });
  if (rows.length !== list.length) throw new CatalogError(400, "invalid_items", "Unele produse nu aparțin târgului.");
  return list;
}

async function fairCategoryIds(db, fairId, ids) {
  const list = [...new Set((ids || []).map(String))];
  if (!list.length) return [];
  const rows = await db.artfestFairCatalogCategory.findMany({ where: { id: { in: list }, fairId }, select: { id: true } });
  if (rows.length !== list.length) throw new CatalogError(400, "invalid_categories", "Categorii invalide.");
  return list;
}

/** Atribuire în bloc: add / remove / set (set = exact aceste categorii pentru fiecare produs). */
export async function assignCategories({ body = {}, adminId, db = prisma }) {
  const fair = await requireFair(db);
  const itemIds = await fairItems(db, fair.id, body.itemIds);
  const categoryIds = await fairCategoryIds(db, fair.id, body.categoryIds);
  const mode = String(body.mode || "add");
  if (!["add", "remove", "set"].includes(mode)) throw new CatalogError(400, "invalid_mode", "Mod invalid.");
  if (mode !== "set" && !categoryIds.length) throw new CatalogError(400, "invalid_categories", "Alege cel puțin o categorie.");
  await db.$transaction(async (tx) => {
    if (mode === "remove" || mode === "set") {
      await tx.artfestFairCatalogItemCategory.deleteMany({
        where: { inventoryItemId: { in: itemIds }, ...(mode === "remove" ? { categoryId: { in: categoryIds } } : {}) },
      });
    }
    if (mode === "add" || mode === "set") {
      const data = itemIds.flatMap((inventoryItemId) => categoryIds.map((categoryId) => ({ inventoryItemId, categoryId, createdById: adminId || null })));
      if (data.length) await tx.artfestFairCatalogItemCategory.createMany({ data, skipDuplicates: true });
    }
  });
  invalidateCatalogCache();
  return { ok: true, items: itemIds.length, categories: categoryIds.length, mode };
}

/** Acceptă sugestiile (categoria marketplace -> categoria catalogului) pentru produsele date / toate. */
export async function acceptSuggestions({ body = {}, adminId, db = prisma, now = new Date() }) {
  const listed = await listCatalogItems({ db, now, filter: "suggestions" });
  const only = Array.isArray(body.itemIds) && body.itemIds.length ? new Set(body.itemIds.map(String)) : null;
  const data = listed.items
    .filter((r) => !only || only.has(r.id))
    .flatMap((r) => r.suggestions.map((c) => ({ inventoryItemId: r.id, categoryId: c.id, createdById: adminId || null })));
  if (data.length) await db.artfestFairCatalogItemCategory.createMany({ data, skipDuplicates: true });
  invalidateCatalogCache();
  return { ok: true, applied: data.length };
}

/** Recomandat / ascuns / fotografie de prezentare (fără a modifica inventarul). */
export async function setItemFlags({ id, body = {}, adminId, db = prisma }) {
  const fair = await requireFair(db);
  const [itemId] = await fairItems(db, fair.id, [id]);
  const data = {};
  if (body.featured !== undefined) data.featured = body.featured === true;
  if (body.hidden !== undefined) data.hidden = body.hidden === true;
  if (body.imageUrl !== undefined) {
    const v = URL_OR_EMPTY(body.imageUrl);
    if (v === undefined) throw new CatalogError(400, "invalid_fields", "Fotografie invalidă.", { fields: { imageUrl: "Adresă https:// invalidă." } });
    data.imageUrl = v;
  }
  const row = await db.artfestFairCatalogItem.upsert({
    where: { inventoryItemId: itemId },
    create: { inventoryItemId: itemId, fairId: fair.id, ...data, updatedById: adminId || null },
    update: { ...data, updatedById: adminId || null },
  });
  invalidateCatalogCache();
  return { item: row };
}

/**
 * Ascunde / afișează în bloc: produsele selectate SAU toate produsele unui vânzător (vendorId / "ARTFEST").
 * Scrie DOAR ArtfestFairCatalogItem.hidden: stocul, inventarul, participarea, POS-ul și deconturile rămân
 * neatinse; un produs fără stoc nu devine public chiar dacă e „afișat” (regulile POS decid în continuare).
 */
export async function setItemsVisibility({ body = {}, adminId, db = prisma }) {
  const fair = await requireFair(db);
  if (typeof body.hidden !== "boolean") throw new CatalogError(400, "invalid_fields", "Alege: ascunde sau afișează.");
  let itemIds;
  if (body.vendorKey !== undefined && body.vendorKey !== null && body.vendorKey !== "") {
    const key = String(body.vendorKey);
    // aceeași regulă de proprietar ca POS / deconturi (isArtfestOwned = fără vendorId)
    const rows = await db.artfestFairInventoryItem.findMany({ where: { fairId: fair.id, vendorId: key === "ARTFEST" ? null : key }, select: { id: true } });
    itemIds = rows.map((r) => r.id);
    if (!itemIds.length) throw new CatalogError(404, "vendor_items_missing", "Vânzătorul nu are produse la târg.");
  } else {
    itemIds = await fairItems(db, fair.id, body.itemIds);
  }
  await db.$transaction(async (tx) => {
    await tx.artfestFairCatalogItem.createMany({
      data: itemIds.map((inventoryItemId) => ({ inventoryItemId, fairId: fair.id, hidden: body.hidden, updatedById: adminId || null })),
      skipDuplicates: true,
    });
    await tx.artfestFairCatalogItem.updateMany({ where: { fairId: fair.id, inventoryItemId: { in: itemIds } }, data: { hidden: body.hidden, updatedById: adminId || null } });
  });
  invalidateCatalogCache();
  return { ok: true, items: itemIds.length, hidden: body.hidden };
}

/* ===================== editorul de prezentare (doar catalogul /cadou) ===================== */

export const PRESENTATION_LIMITS = Object.freeze({ title: 200, description: 5000, photos: CATALOG_MAX_PHOTOS });

// câmpurile noi lipsesc din clientul Prisma / din bază (migrația 20261214130000 neaplicată sau client vechi)
function presentationMigrationMissing(error) {
  const text = `${error?.name || ""} ${error?.code || ""} ${error?.meta?.code || ""} ${error?.message || ""}`;
  return /Unknown (argument|field)|titleOverride|descriptionOverride|extraImageUrls|42703|P2022/i.test(text);
}

async function presentationEntry(db, id) {
  const data = await loadCatalogData({ db, scope: "admin", itemIds: [String(id || "")] });
  if (!data) throw new CatalogError(409, "fair_missing", "Târgul nu este configurat.");
  const e = data.entries.find((x) => x.item.id === String(id));
  if (!e) throw new CatalogError(404, "item_not_found", "Produsul nu există în inventarul târgului.");
  return { data, e };
}

function presentationView(data, e) {
  const priced = e.base ? pricedEntry(data, e, 1) : null;
  const originals = originalImages(e.item, e.product);
  return {
    id: e.item.id,
    // doar pentru context (NU se pot modifica din editor)
    code: e.item.barcode || null,
    vendorName: e.vendorName,
    priceCents: priced ? priced.c.lineGrossCents : null,
    availableQty: e.item.availableQty,
    availability: e.availability,
    visible: e.visible,
    hidden: Boolean(e.catalogItem?.hidden),
    original: {
      title: originalTitle(e.item),
      description: plainDescription(e.product?.description || "", 5000) || "",
      images: originals,
    },
    custom: {
      title: e.catalogItem?.titleOverride || "",
      description: e.catalogItem?.descriptionOverride || "",
      images: Array.isArray(e.catalogItem?.extraImageUrls) ? e.catalogItem.extraImageUrls : [],
      legacyImageUrl: e.catalogItem?.imageUrl || null,
    },
    // ce vede clientul acum
    current: { title: e.title, description: plainDescription(e.descriptionSource || "", 2000) || "", images: e.images },
    limits: PRESENTATION_LIMITS,
  };
}

export async function getItemPresentation({ id, db = prisma }) {
  const { data, e } = await presentationEntry(db, id);
  return { item: presentationView(data, e) };
}

// gazde permise pentru fotografiile noi: R2 public (uploadurile Admin), originalele produsului, galeria existentă
function allowedImageHost(url, { originals, existing, env }) {
  if (originals.includes(url) || existing.includes(url)) return true;
  const base = String(env.R2_PUBLIC_BASE_URL || "").trim();
  if (!base) return true; // fără configurare R2 (dezvoltare / teste): doar https
  try {
    return new URL(url).host.toLowerCase() === new URL(base).host.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Salvează prezentarea DOAR în ArtfestFairCatalogItem (titleOverride / descriptionOverride /
 * extraImageUrls). Nu atinge inventarul (preț, stoc, cod AF, vânzător), comisioanele, vânzările,
 * deconturile, produsul din marketplace sau fișierele din R2. reset=true => revenire la original.
 * Nu declanșează analize AI: amprenta se schimbă, produsul apare ca „modificat” (reanalizare la cerere).
 */
export async function updateItemPresentation({ id, body = {}, adminId, db = prisma, env = process.env }) {
  const fair = await requireFair(db);
  const { e } = await presentationEntry(db, id);
  if (e.item.fairId !== fair.id) throw new CatalogError(404, "item_not_found", "Produsul nu există în inventarul târgului.");
  const allowedKeys = new Set(["title", "description", "images", "reset"]);
  const extra = Object.keys(body || {}).filter((k) => !allowedKeys.has(k));
  if (extra.length) throw new CatalogError(400, "invalid_fields", "Editorul modifică doar denumirea, descrierea și fotografiile din catalog.", { fields: Object.fromEntries(extra.map((k) => [k, "Câmp nepermis."])) });

  let data;
  if (body.reset === true) {
    data = { titleOverride: null, descriptionOverride: null, extraImageUrls: [], imageUrl: null };
  } else {
    const fields = {};
    const title = body.title === undefined ? undefined : String(body.title ?? "").replace(/\s+/g, " ").trim();
    if (title !== undefined && title.length > PRESENTATION_LIMITS.title) fields.title = `Maximum ${PRESENTATION_LIMITS.title} de caractere.`;
    let description;
    if (body.description !== undefined) {
      // text simplu (afișat ca text în pagină); fără caractere de control
      description = String(body.description ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "").trim();
      if (description.length > PRESENTATION_LIMITS.description) fields.description = `Maximum ${PRESENTATION_LIMITS.description} de caractere.`;
    }
    let images;
    if (body.images !== undefined) {
      if (!Array.isArray(body.images)) fields.images = "Listă de fotografii invalidă.";
      else {
        const originals = originalImages(e.item, e.product);
        const existing = [...(e.catalogItem?.extraImageUrls || []), e.catalogItem?.imageUrl].filter(Boolean);
        images = [];
        for (const raw of body.images) {
          const url = String(raw ?? "").trim();
          if (!url || url.length > 1000 || !/^https:\/\/[^\s]+$/i.test(url)) {
            fields.images = "Fiecare fotografie trebuie să fie o adresă https validă.";
            break;
          }
          if (!allowedImageHost(url, { originals, existing, env })) {
            fields.images = "Fotografiile trebuie încărcate prin Artfest (sau alese dintre cele originale).";
            break;
          }
          if (!images.includes(url)) images.push(url); // duplicatele se elimină
        }
        if (!fields.images && images.length > PRESENTATION_LIMITS.photos) fields.images = `Maximum ${PRESENTATION_LIMITS.photos} fotografii.`;
      }
    }
    if (Object.keys(fields).length) throw new CatalogError(400, "invalid_fields", "Verifică datele prezentării.", { fields });
    data = {};
    if (title !== undefined) data.titleOverride = title && title !== originalTitle(e.item) ? title : null;
    if (description !== undefined) data.descriptionOverride = description || null;
    if (images !== undefined) {
      // galeria identică cu originalele (aceeași ordine) = fără personalizare
      const originals = originalImages(e.item, e.product);
      const same = images.length === originals.length && images.every((u, i) => u === originals[i]);
      data.extraImageUrls = same ? [] : images;
      // galeria editată înlocuiește vechea „fotografie de catalog” unică
      data.imageUrl = null;
    }
  }
  try {
    await db.artfestFairCatalogItem.upsert({
      where: { inventoryItemId: e.item.id },
      create: { inventoryItemId: e.item.id, fairId: fair.id, ...data, updatedById: adminId || null },
      update: { ...data, updatedById: adminId || null },
    });
  } catch (error) {
    if (presentationMigrationMissing(error)) {
      throw new CatalogError(409, "presentation_migration_pending", "Editorul necesită migrația 20261214130000_artfest_fair_catalog_item_presentation (și prisma generate).");
    }
    throw error;
  }
  invalidateCatalogCache();
  return getItemPresentation({ id: e.item.id, db });
}

/* ===================== ambalaje ===================== */

export async function listPackaging({ db = prisma, now = new Date() }) {
  const data = await loadCatalogData({ db, now, scope: "admin" });
  if (!data) throw new CatalogError(409, "fair_missing", "Târgul nu este configurat.");
  const byItem = new Map(data.entries.map((e) => [e.item.id, e]));
  const options = data.packaging.map((p) => {
    const e = p.inventoryItemId ? byItem.get(p.inventoryItemId) : null;
    const priced = e?.base ? pricedEntry(data, e, 1) : null;
    const inventoryPriceCents = priced ? priced.c.lineGrossCents : null;
    const warnings = [];
    if (!p.inventoryItemId) warnings.push("Nelegat de inventar: nu apare public și nu poate fi încasat prin POS.");
    else if (!e) warnings.push("Produsul din inventar nu mai este activ.");
    else {
      if (!e.sellable) warnings.push(`Produsul din inventar nu se poate vinde: ${REASON_LABELS[e.reasons[0]] || e.reasons[0]}.`);
      if (inventoryPriceCents !== null && inventoryPriceCents !== p.displayPriceCents) {
        warnings.push(
          "Prețul din inventar s-a schimbat după configurare. Clientul vede, rezervă și plătește prețul din inventar; rezervările deja făcute păstrează prețul confirmat. Salvează opțiunea ca să actualizezi evidența."
        );
      }
      if (e.publicAvailable <= 0) warnings.push("Stoc epuizat.");
    }
    return {
      ...p,
      inventory: e
        ? { id: e.item.id, title: e.item.titleSnapshot, availableQty: e.item.availableQty, publicAvailable: e.publicAvailable, priceCents: inventoryPriceCents, sellable: e.sellable }
        : null,
      publicVisible: Boolean(p.isActive && e && e.sellable && e.publicAvailable > 0 && isArtfestOwned(e.item)),
      warnings,
    };
  });
  const linked = new Set(data.packaging.map((p) => p.inventoryItemId).filter(Boolean));
  const candidates = data.entries
    .filter((e) => isArtfestOwned(e.item) && !linked.has(e.item.id))
    .map((e) => ({ id: e.item.id, title: e.item.titleSnapshot, availableQty: e.item.availableQty, status: e.item.status, priceCents: e.base ? e.base.c.lineGrossCents : null }));
  return { options, candidates };
}

/** Prețul pe bucată al unui produs din inventar, exact ca în catalog / POS (null = nu se poate vinde acum). */
async function inventoryUnitPrice(db, itemId, now) {
  const data = await loadCatalogData({ db, now, scope: "admin", itemIds: [itemId] });
  const e = data?.entries.find((x) => x.item.id === itemId);
  const priced = e?.base ? pricedEntry(data, e, 1) : null;
  return priced ? priced.c.lineGrossCents : null;
}

/*
 * Prețul unei opțiuni legate de inventar = prețul din inventar (sursa unică: catalog, rezervare și POS).
 * Un preț configurat diferit e refuzat; prețul din inventar NU se modifică de aici.
 */
async function packagingInput(db, fairId, body, { partial = false, selfId = null, existing = null, now = new Date() } = {}) {
  const out = {};
  const fields = {};
  if (!partial || body.name !== undefined) {
    const name = cleanText(body.name, 80);
    if (name.length < 2) fields.name = "Denumirea are minimum 2 caractere.";
    else out.name = name;
  }
  if (body.description !== undefined) out.description = cleanText(body.description, 300) || null;
  if (!partial || body.kind !== undefined) {
    const kind = String(body.kind || "BAG");
    // ACCESSORY: scrisoare / felicitare / set - fiecare legat de propriul produs Artfest din inventar
    if (!["BAG", "WRAP", "ACCESSORY"].includes(kind)) fields.kind = "Tip invalid.";
    else out.kind = kind;
  }
  const priceGiven = body.displayPriceCents !== undefined && body.displayPriceCents !== null && body.displayPriceCents !== "";
  if (priceGiven) {
    const c = Number(body.displayPriceCents);
    if (!Number.isInteger(c) || c < 1 || c > 1_000_000) fields.displayPriceCents = "Preț invalid.";
    else out.displayPriceCents = c;
  }
  if (body.imageUrl !== undefined) {
    const v = URL_OR_EMPTY(body.imageUrl);
    if (v === undefined) fields.imageUrl = "Adresă https:// invalidă.";
    else out.imageUrl = v;
  }
  if (body.sortOrder !== undefined) {
    const n = Number(body.sortOrder);
    if (!Number.isInteger(n)) fields.sortOrder = "Ordine invalidă.";
    else out.sortOrder = n;
  }
  if (body.isActive !== undefined) out.isActive = body.isActive === true;
  if (body.inventoryItemId !== undefined) {
    if (body.inventoryItemId === null || body.inventoryItemId === "") out.inventoryItemId = null;
    else {
      const item = await db.artfestFairInventoryItem.findFirst({ where: { id: String(body.inventoryItemId), fairId }, select: { id: true, vendorId: true, status: true } });
      if (!item || item.vendorId) fields.inventoryItemId = "Alege un produs Artfest - stoc propriu din inventarul târgului.";
      else {
        const other = await db.artfestFairCatalogPackaging.findFirst({ where: { inventoryItemId: item.id, ...(selfId ? { id: { not: selfId } } : {}) } });
        if (other) fields.inventoryItemId = "Produsul este deja legat de altă opțiune.";
        else out.inventoryItemId = item.id;
      }
    }
  }
  const linkedItemId = out.inventoryItemId !== undefined ? out.inventoryItemId : existing?.inventoryItemId || null;
  if (linkedItemId && !fields.inventoryItemId) {
    const inv = await inventoryUnitPrice(db, linkedItemId, now);
    if (inv !== null) {
      if (priceGiven && out.displayPriceCents !== undefined && out.displayPriceCents !== inv) {
        fields.displayPriceCents = `Prețul vine din inventar (${(inv / 100).toFixed(2).replace(".", ",")} lei). Modifică-l în inventar, dacă e cazul.`;
      } else out.displayPriceCents = inv;
    }
  }
  if (!partial && out.displayPriceCents === undefined && !fields.displayPriceCents) {
    fields.displayPriceCents = linkedItemId ? "Produsul din inventar nu are un preț de vânzare valid." : "Preț invalid.";
  }
  if (Object.keys(fields).length) throw new CatalogError(400, "invalid_fields", "Verifică opțiunea de ambalare.", { fields });
  return out;
}

export async function createPackaging({ body = {}, adminId, db = prisma, now = new Date() }) {
  const fair = await requireFair(db);
  const data = await packagingInput(db, fair.id, body, { now });
  await db.artfestFairCatalogPackaging.create({ data: { fairId: fair.id, ...data, updatedById: adminId || null } });
  invalidateCatalogCache();
  return listPackaging({ db, now });
}

export async function updatePackaging({ id, body = {}, adminId, db = prisma, now = new Date() }) {
  const fair = await requireFair(db);
  const p = await db.artfestFairCatalogPackaging.findFirst({ where: { id: String(id || ""), fairId: fair.id } });
  if (!p) throw new CatalogError(404, "not_found", "Opțiunea nu există.");
  const data = await packagingInput(db, fair.id, body, { partial: true, selfId: p.id, existing: p, now });
  await db.artfestFairCatalogPackaging.update({ where: { id: p.id }, data: { ...data, updatedById: adminId || null } });
  invalidateCatalogCache();
  return listPackaging({ db, now });
}

/* ===================== campanii de reducere ===================== */

function promoInput(body, { partial = false } = {}) {
  const out = {};
  const fields = {};
  if (!partial || body.name !== undefined) {
    const name = cleanText(body.name, 120);
    if (name.length < 2) fields.name = "Denumirea are minimum 2 caractere.";
    else out.name = name;
  }
  if (!partial || body.percentBps !== undefined) {
    const n = Number(body.percentBps);
    if (!Number.isInteger(n) || n < PROMO_BPS.min || n > PROMO_BPS.max) fields.percentBps = "Procent între 1% și 90%.";
    else out.percentBps = n;
  }
  if (!partial || body.scope !== undefined) {
    const scope = String(body.scope || "");
    if (!["ALL", "VENDOR", "CATEGORY", "ITEMS", "ARTFEST_OWN"].includes(scope)) fields.scope = "Alege produsele vizate.";
    else out.scope = scope;
  }
  if (!partial || body.funding !== undefined) {
    const f = String(body.funding || "");
    if (!["ARTFEST", "VENDOR"].includes(f)) fields.funding = "Alege cine suportă reducerea.";
    else out.funding = f;
  }
  if (body.vendorId !== undefined) out.vendorId = body.vendorId ? String(body.vendorId) : null;
  if (body.categoryId !== undefined) out.categoryId = body.categoryId ? String(body.categoryId) : null;
  if (body.itemIds !== undefined) out.itemIds = Array.isArray(body.itemIds) ? [...new Set(body.itemIds.map(String))].slice(0, 500) : [];
  for (const k of ["startsAt", "endsAt"]) {
    if (body[k] !== undefined) {
      if (!body[k]) out[k] = null;
      else {
        const d = new Date(body[k]);
        if (Number.isNaN(d.getTime())) fields[k] = "Dată invalidă.";
        else out[k] = d;
      }
    }
  }
  if (out.startsAt && out.endsAt && out.endsAt <= out.startsAt) fields.endsAt = "Sfârșitul trebuie să fie după început.";
  if (Object.keys(fields).length) throw new CatalogError(400, "invalid_fields", "Verifică campania.", { fields });
  return out;
}

function validateTargets(p) {
  if (p.scope === "VENDOR" && !p.vendorId) throw new CatalogError(400, "invalid_fields", "Alege vânzătorul.", { fields: { vendorId: "Obligatoriu." } });
  if (p.scope === "CATEGORY" && !p.categoryId) throw new CatalogError(400, "invalid_fields", "Alege categoria.", { fields: { categoryId: "Obligatoriu." } });
  if (p.scope === "ITEMS" && !(p.itemIds || []).length) throw new CatalogError(400, "invalid_fields", "Alege produsele.", { fields: { itemIds: "Obligatoriu." } });
  if (p.scope === "ARTFEST_OWN" && p.funding === "VENDOR") {
    throw new CatalogError(400, "invalid_fields", "Produsele proprii Artfest nu au vânzător care să suporte reducerea.", { fields: { funding: "Doar Artfest." } });
  }
}

function promoApprovalView(settings, env) {
  return {
    approved: Boolean(settings?.promosApprovedAt),
    approvedAt: settings?.promosApprovedAt || null,
    approvedById: settings?.promosApprovedById || null,
    note: settings?.promosApprovalNote || null,
    killSwitch: promoKillSwitchOn(env),
    effective: promoActivationApproved({ settings, env }),
  };
}

async function catalogSettings(db, fairId) {
  return db.artfestFairCatalogSettings.findUnique({ where: { fairId } });
}

export async function listPromos({ db = prisma, env = process.env }) {
  const fair = await requireFair(db);
  const [promos, settings] = await Promise.all([
    db.artfestFairCatalogPromo.findMany({ where: { fairId: fair.id }, orderBy: { createdAt: "desc" } }),
    catalogSettings(db, fair.id),
  ]);
  return { promos, activationApproved: promoActivationApproved({ settings, env }), approval: promoApprovalView(settings, env) };
}

/**
 * Aprobarea (sau retragerea aprobării) campaniilor de reducere, din Admin. Aprobarea cere confirmarea că
 * informațiile despre prețul anterior au fost verificate. Retragerea oprește IMEDIAT aplicarea oricărei
 * campanii active în catalog (rezervările deja trimise își păstrează prețul promis). Nu activează nimic.
 */
export async function setPromosApproval({ body = {}, adminId, db = prisma, now = new Date(), env = process.env }) {
  const fair = await requireFair(db);
  const settings = await catalogSettings(db, fair.id);
  if (!settings) throw new CatalogError(409, "settings_missing", "Deschide întâi setările catalogului.");
  if (typeof body.approved !== "boolean") throw new CatalogError(400, "invalid_fields", "Alege: aprobă sau retrage aprobarea.");
  let data;
  if (body.approved) {
    const note = cleanText(body.note, 300);
    const fields = {};
    if (body.previousPriceRulesReviewed !== true) fields.previousPriceRulesReviewed = "Confirmă că regulile privind prețul anterior au fost verificate.";
    if (body.financialRulesReviewed !== true) fields.financialRulesReviewed = "Confirmă că mecanismul financiar a fost verificat.";
    if (note.length < 5) fields.note = "Scrie cine a aprobat și pe ce bază (min. 5 caractere).";
    if (Object.keys(fields).length) throw new CatalogError(400, "invalid_fields", "Aprobarea cere confirmările de mai jos.", { fields });
    data = { promosApprovedAt: now, promosApprovedById: adminId || null, promosApprovalNote: note };
  } else {
    data = { promosApprovedAt: null, promosApprovedById: null, promosApprovalNote: cleanText(body.note, 300) || null };
  }
  await db.artfestFairCatalogSettings.update({ where: { fairId: fair.id }, data: { ...data, updatedById: adminId || null } });
  invalidateCatalogCache();
  return listPromos({ db, env });
}

async function validateItemIds(db, fairId, p) {
  if (p.scope === "ITEMS" && (p.itemIds || []).length) await fairItems(db, fairId, p.itemIds);
}

export async function createPromo({ body = {}, adminId, db = prisma, env }) {
  const fair = await requireFair(db);
  const data = promoInput(body);
  validateTargets({ itemIds: [], ...data });
  await validateItemIds(db, fair.id, data);
  await db.artfestFairCatalogPromo.create({ data: { fairId: fair.id, ...data, status: "DRAFT", createdById: adminId || null } });
  return listPromos({ db, env });
}

async function ownPromo(db, fairId, id) {
  const p = await db.artfestFairCatalogPromo.findFirst({ where: { id: String(id || ""), fairId } });
  if (!p) throw new CatalogError(404, "not_found", "Campania nu există.");
  return p;
}

export async function updatePromo({ id, body = {}, db = prisma, env }) {
  const fair = await requireFair(db);
  const p = await ownPromo(db, fair.id, id);
  if (p.status === "ACTIVE") throw new CatalogError(409, "promo_active", "Oprește campania înainte de a o modifica.");
  const data = promoInput(body, { partial: true });
  validateTargets({ ...p, ...data });
  await validateItemIds(db, fair.id, { ...p, ...data });
  await db.artfestFairCatalogPromo.update({ where: { id: p.id }, data });
  invalidateCatalogCache();
  return listPromos({ db, env });
}

/** Acordul unui vânzător pentru o campanie suportată de vânzător (înregistrat de Admin, cu nota sursei). */
export async function recordVendorConsent({ id, body = {}, adminId, db = prisma, now = new Date(), env }) {
  const fair = await requireFair(db);
  const p = await ownPromo(db, fair.id, id);
  if (p.funding !== "VENDOR") throw new CatalogError(400, "not_vendor_funded", "Campania nu este suportată de vânzători.");
  const vendorId = String(body.vendorId || "");
  const note = cleanText(body.note, 300);
  if (!vendorId || note.length < 5) {
    throw new CatalogError(400, "invalid_fields", "Alege vânzătorul și descrie dovada acordului (ex. „email din 14.12, ora 10:20”).", { fields: { note: "Obligatoriu." } });
  }
  const reg = await db.artfestFairRegistration.findFirst({ where: { fairId: fair.id, vendorId }, select: { id: true } });
  if (!reg) throw new CatalogError(400, "invalid_fields", "Vânzătorul nu participă la târg.", { fields: { vendorId: "Invalid." } });
  const list = (Array.isArray(p.vendorConsents) ? p.vendorConsents : []).filter((c) => c?.vendorId !== vendorId);
  list.push({ vendorId, note, recordedAt: now.toISOString(), recordedById: adminId || null });
  await db.artfestFairCatalogPromo.update({ where: { id: p.id }, data: { vendorConsents: list } });
  return listPromos({ db, env });
}

/**
 * Simularea financiară a campaniei, pe produsele vizibile din catalog: preț normal, preț redus,
 * suma vânzătorului, partea Artfest, costul reducerii Artfest + avertizări. Calculul = POS.
 */
export async function previewPromo({ id, db = prisma, now = new Date() }) {
  const fair = await requireFair(db);
  const p = await ownPromo(db, fair.id, id);
  const data = await loadCatalogData({ db, now, scope: "public" });
  const rows = [];
  const totals = { normalCents: 0, discountedCents: 0, vendorNormalCents: 0, vendorCents: 0, artfestNormalCents: 0, artfestCents: 0, artfestCostCents: 0, artfestLossCents: 0, artfestLossCount: 0 };
  const consents = new Set((Array.isArray(p.vendorConsents) ? p.vendorConsents : []).map((c) => c?.vendorId));
  // simulare: campania tratată ca activă acum, fără perioada ei
  const simulated = { ...p, status: "ACTIVE", startsAt: null, endsAt: null };
  for (const e of data.entries) {
    if (!e.visible || !e.base) continue;
    if (!promoMatches(simulated, { line: e.item, categoryIds: e.categoryIds, now })) continue;
    const normal = financialBreakdown(e.base, e.item);
    let skipped = null;
    if (e.base.autoDiscount || e.base.c.lineDiscountCents > 0) skipped = "Are deja o reducere automată în POS (fără cumul).";
    else if (p.funding === "VENDOR" && isArtfestOwned(e.item)) skipped = "Produs Artfest: nu are vânzător.";
    else if (p.funding === "VENDOR" && !consents.has(e.item.vendorId)) skipped = "Fără acordul vânzătorului înregistrat.";
    const applied = skipped ? null : applyPromoToLine({ base: e.base, promo: simulated, line: e.item, fair, quantity: 1, discounts: data.discounts, now });
    if (applied && !applied.promo) skipped = applied.promoBlocked === "manual_discount_unit_split" ? "Reducerea ar da o sumă negativă vânzătorului." : "Nu se poate aplica.";
    const disc = applied?.promo ? financialBreakdown(applied, e.item) : null;
    rows.push({
      id: e.item.id,
      title: e.item.titleSnapshot,
      creator: e.creator,
      owner: normal.owner,
      normalPriceCents: normal.customerPaysCents,
      discountedPriceCents: disc ? disc.customerPaysCents : null,
      vendorNormalCents: normal.vendorNetCents,
      vendorCents: disc ? disc.vendorNetCents : null,
      artfestNormalCents: normal.artfestCents,
      artfestCents: disc ? disc.artfestCents : null,
      artfestCostCents: disc ? disc.artfestDiscountCostCents : 0,
      artfestNegative: disc ? disc.artfestNegative : false,
      revenueIsNotProfit: normal.revenueIsNotProfit,
      skipped,
    });
    if (disc) {
      totals.normalCents += normal.customerPaysCents;
      totals.discountedCents += disc.customerPaysCents;
      totals.vendorNormalCents += normal.vendorNetCents;
      totals.vendorCents += disc.vendorNetCents;
      totals.artfestNormalCents += normal.artfestCents;
      totals.artfestCents += disc.artfestCents;
      totals.artfestCostCents += disc.artfestDiscountCostCents;
      if (disc.artfestNegative) {
        totals.artfestLossCents += Math.abs(Math.min(0, disc.artfestCents));
        totals.artfestLossCount += 1;
      }
    }
  }
  const warnings = [];
  if (rows.some((r) => r.artfestNegative)) warnings.push("La unele produse suma rămasă Artfest devine NEGATIVĂ (Artfest plătește din buzunar).");
  if (rows.some((r) => r.revenueIsNotProfit && r.discountedPriceCents !== null)) {
    warnings.push("Produse proprii Artfest: suma afișată este încasare, nu profit (costul de producție / achiziție nu e în sistem).");
  }
  if (p.funding === "VENDOR") warnings.push("Reducerea suportată de vânzători scade suma cuvenită lor: se aplică doar vânzătorilor cu acord înregistrat.");
  warnings.push("Reducerea se aplică doar rezervărilor online din catalog, nu automat vânzărilor directe din POS.");
  return { promo: p, rows, totals, warnings, unit: "1 bucată per produs", appliesTo: "online_reservations" };
}

export async function setPromoStatus({ id, body = {}, adminId, db = prisma, now = new Date(), env = process.env }) {
  const fair = await requireFair(db);
  const p = await ownPromo(db, fair.id, id);
  const status = String(body.status || "");
  if (!["ACTIVE", "PAUSED", "DRAFT"].includes(status)) throw new CatalogError(400, "invalid_status", "Status invalid.");
  if (status === "ACTIVE") {
    // BLOCAT până la aprobarea explicită din Admin (mecanismul financiar + regulile prețului anterior)
    const settings = await catalogSettings(db, fair.id);
    if (!promoActivationApproved({ settings, env })) {
      throw new CatalogError(409, "activation_not_approved", "Activarea campaniilor este blocată până la aprobarea din Admin (mecanism financiar + prețul anterior).");
    }
    if (body.previewAcknowledged !== true) {
      throw new CatalogError(400, "preview_required", "Verifică simularea financiară și confirmă explicit înainte de activare.");
    }
    validateTargets(p);
    await validateItemIds(db, fair.id, p);
    if (p.funding === "VENDOR" && !(Array.isArray(p.vendorConsents) && p.vendorConsents.length)) {
      throw new CatalogError(409, "vendor_consent_required", "Campania suportată de vânzători nu are niciun acord înregistrat: nu s-ar aplica nimănui.");
    }
    // pierdere pentru Artfest: activarea doar cu confirmarea EXACTĂ a sumei (nu din greșeală)
    const sim = await previewPromo({ id: p.id, db, now });
    if (sim.totals.artfestLossCount > 0 && Number(body.artfestLossAcknowledgedCents) !== sim.totals.artfestLossCents) {
      throw new CatalogError(409, "artfest_loss", `La ${sim.totals.artfestLossCount} produse Artfest ar pierde bani (total ${(sim.totals.artfestLossCents / 100).toFixed(2)} lei per bucată vândută). Confirmă explicit suma sau modifică campania.`, {
        artfestLossCents: sim.totals.artfestLossCents,
        artfestLossCount: sim.totals.artfestLossCount,
        rows: sim.rows.filter((r) => r.artfestNegative).map((r) => ({ id: r.id, title: r.title, artfestCents: r.artfestCents })),
      });
    }
  }
  await db.artfestFairCatalogPromo.update({
    where: { id: p.id },
    data: { status, ...(status === "ACTIVE" ? { activatedAt: now, activatedById: adminId || null } : {}) },
  });
  invalidateCatalogCache();
  return listPromos({ db, env });
}

/* ===================== QR + previzualizare ===================== */

export async function catalogQr({ format = "svg", env = process.env } = {}) {
  const text = publicCatalogUrl(env);
  if (format === "png") {
    return { type: "image/png", body: await bwipjs.toBuffer({ bcid: "qrcode", text, scale: 12, eclevel: "M", paddingwidth: 4, paddingheight: 4, backgroundcolor: "FFFFFF" }), text };
  }
  return { type: "image/svg+xml", body: bwipjs.toSVG({ bcid: "qrcode", text, eclevel: "M", paddingwidth: 4, paddingheight: 4, backgroundcolor: "FFFFFF" }), text };
}

/** Previzualizarea Admin: aceeași proiecție publică, chiar dacă catalogul e oprit (fără cache). */
export async function previewCatalog({ db = prisma, now = new Date() } = {}) {
  await ensureCatalogSetup({ db });
  const data = await loadCatalogData({ db, now, scope: "public" });
  const catalog = buildPublicCatalog(data, { now });
  return { ...catalog, preview: true };
}
