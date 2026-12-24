// backend/src/services/marketplace/marketplaceEligibility.js
//
// Eligibilitatea marketplace PER MAGAZIN (VendorService.marketplaceStatus) - singurul loc care o scrie.
//   - magazinele existente rămân ELIGIBLE (default-ul coloanei);
//   - magazin nou: ELIGIBLE, cu excepția furnizorilor cu domeniul de activitate CONFIRMAT/înregistrat
//     „Alt domeniu” (Vendor.activityDomain = OTHER) -> INDEPENDENT_ONLY. Preferința din onboarding nu
//     poate ocoli asta (o poate doar restrânge), iar domeniul declarat nu e singurul criteriu: Admin
//     decide per magazin;
//   - schimbările: DOAR Admin, cu motiv obligatoriu, istoric în MarketplaceEligibilityEvent;
//   - intrarea în marketplace (-> ELIGIBLE): produsele magazinului moderate după politica independentă
//     (sau create cât timp magazinul nu era eligibil) sunt re-verificate după regulile marketplace
//     ÎNAINTE de a deveni vizibile;
//   - nicio schimbare retroactivă în comenzi, facturi, decontări, stoc, recenzii, colecții, abonamente
//     sau domenii: acestea nu sunt atinse aici.

import { BUSINESS_DOMAINS } from "../../config/vendorOnboarding.js";
import { prisma as defaultPrisma } from "../../db.js";
import {
  ACTIVITY_DOMAINS,
  MARKETPLACE_STATUSES,
  effectiveStoreDomain,
  marketplaceFieldsSupported,
  notifyMarketplaceVisibilityChange,
  storeActivityDomainSelect,
  storeActivityDomainSupported,
} from "../../lib/marketplaceVisibility.js";
import { MODERATION_POLICIES, isProductAiModerationEnabled, moderateSavedProduct, normalizeModerationPolicy } from "../productAiModeration.js";
import { enqueueModerationJob, kickProductModerationWorker, shouldQueueModeration } from "../productModerationQueue.js";

export const REASON_MIN = 10;
export const REASON_MAX = 1000;

export const ELIGIBILITY_ACTIONS = Object.freeze({
  STORE_STATUS_CHANGE: "store_status_change",
  ACTIVITY_DOMAIN_CHANGE: "vendor_activity_domain_change",
  REVIEW_REQUESTED: "store_review_requested",
  PRODUCTS_RECHECK: "store_products_marketplace_recheck",
  STORE_ACTIVITY_DOMAIN_CHANGE: "store_activity_domain_change",
});

export class MarketplaceEligibilityError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function requireSupported() {
  if (!marketplaceFieldsSupported()) {
    throw new MarketplaceEligibilityError(
      503,
      "marketplace_migration_pending",
      "Eligibilitatea marketplace nu este încă disponibilă (migrația bazei de date nu este aplicată)."
    );
  }
}

function requireAdmin(actor) {
  if (!actor?.userId || actor.role !== "ADMIN") {
    throw new MarketplaceEligibilityError(403, "admin_only", "Doar un administrator poate schimba eligibilitatea marketplace.");
  }
}

export function cleanReason(reason) {
  const text = String(reason ?? "").replace(/\s+/g, " ").trim();
  if (text.length < REASON_MIN) {
    throw new MarketplaceEligibilityError(400, "reason_required", `Motivul este obligatoriu (minimum ${REASON_MIN} caractere).`, {
      fields: { reason: `Scrie motivul (minimum ${REASON_MIN} caractere).` },
    });
  }
  return text.slice(0, REASON_MAX);
}

/* ---------------- magazin nou ---------------- */

/**
 * Câmpurile de eligibilitate pentru un magazin NOU al furnizorului (de pus în vendorService.create).
 * Înainte de migrație: {} (comportamentul de azi).
 */
/** Furnizor „Alt domeniu”: magazinele lui nu pot fi decât exclusiv independente (marketplace = handmade). */
export const OTHER_DOMAIN_STORE_STATUS = "INDEPENDENT_ONLY";

/** Tipurile de servicii pe care le poate crea un furnizor „Alt domeniu”: doar magazinul online. */
export const OTHER_DOMAIN_SERVICE_CODES = Object.freeze(["products"]);

/**
 * Verifică tipurile de servicii cerute la creare. Furnizor „Alt domeniu”: doar magazin online (serviciile
 * pentru evenimente apar doar în marketplace, iar site-urile de prezentare nu sunt încă disponibile).
 * @returns {null | { status, error, message }}
 */
export async function otherDomainServiceTypesBlock(db, vendorId, types) {
  if (!marketplaceFieldsSupported() || !vendorId || !Array.isArray(types) || !types.length) return null;
  const vendor = await db.vendor.findUnique({ where: { id: String(vendorId) }, select: { activityDomain: true } });
  if (vendor?.activityDomain !== "OTHER") return null;
  const blocked = types.filter((t) => !OTHER_DOMAIN_SERVICE_CODES.includes(t?.code)).map((t) => t.code);
  if (!blocked.length) return null;
  return {
    status: 409,
    error: "service_type_unavailable_for_domain",
    message: "Pentru alt domeniu de activitate poți crea doar un magazin online.",
    blocked,
  };
}

export async function newStoreMarketplaceData(db, vendorId, { requestedDomain = null } = {}) {
  if (!marketplaceFieldsSupported() || !vendorId) {
    if (requestedDomain === "OTHER") throw storeDomainPending();
    return {};
  }
  const vendor = await db.vendor.findUnique({ where: { id: String(vendorId) }, select: { activityDomain: true } });
  const accountOther = vendor?.activityDomain === "OTHER";
  if (!requestedDomain) return accountOther ? { marketplaceStatus: OTHER_DOMAIN_STORE_STATUS } : {};
  if (!ACTIVITY_DOMAINS.includes(requestedDomain)) {
    throw new MarketplaceEligibilityError(400, "invalid_domain", "Domeniu de activitate invalid.", { fields: { activityDomain: "Alege domeniul." } });
  }
  // furnizorul poate doar RESTRÂNGE: un cont „Alt domeniu” nu își creează singur un magazin handmade
  if (requestedDomain === "HANDMADE_EVENTS") {
    if (accountOther) {
      throw new MarketplaceEligibilityError(
        409,
        "domain_restricted",
        "Contul tău este înregistrat pentru alt domeniu de activitate. Pentru un magazin handmade sau pentru evenimente, contactează echipa Artfest."
      );
    }
    return {};
  }
  // magazin „Alt domeniu” la un cont handmade: doar cu clasificarea per magazin (migrația aplicată)
  if (accountOther) return { marketplaceStatus: OTHER_DOMAIN_STORE_STATUS, ...(storeActivityDomainSupported() ? { activityDomain: "OTHER" } : {}) };
  // opțiunea e oprită temporar (config/vendorOnboarding.js): o activare nouă e refuzată și în backend
  if (!BUSINESS_DOMAINS.other.available) {
    throw new MarketplaceEligibilityError(409, "option_unavailable", "Magazinele din alt domeniu de activitate vor fi disponibile în curând.");
  }
  if (!storeActivityDomainSupported()) throw storeDomainPending();
  return { marketplaceStatus: OTHER_DOMAIN_STORE_STATUS, activityDomain: "OTHER" };
}

function storeDomainPending() {
  return new MarketplaceEligibilityError(503, "store_domain_migration_pending", "Magazinele din alt domeniu de activitate nu sunt încă disponibile pentru acest cont.");
}

/* ---------------- re-verificarea la intrarea în marketplace ---------------- */

/** De când magazinul NU a fost eligibil (ultima ieșire din marketplace / crearea lui ca independent). */
async function nonEligibleSince(tx, service) {
  const lastExit = await tx.marketplaceEligibilityEvent.findFirst({
    where: { serviceId: service.id, action: ELIGIBILITY_ACTIONS.STORE_STATUS_CHANGE, fromValue: "ELIGIBLE" },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  return lastExit?.createdAt || service.createdAt;
}

/**
 * Produsele de re-verificat când magazinul intră în marketplace: APPROVED / PENDING și
 * (analizate după politica independentă SAU fără politică marketplace explicită și create cât timp
 * magazinul nu era eligibil). Produsele analizate explicit după regulile marketplace rămân neatinse.
 */
export function needsMarketplaceRecheck(product, since) {
  if (!["APPROVED", "PENDING"].includes(product.moderationStatus)) return false;
  const policy = product.aiModeration?.policy;
  if (policy === MODERATION_POLICIES.INDEPENDENT) return true;
  if (policy === MODERATION_POLICIES.MARKETPLACE) return false;
  return Boolean(since && product.createdAt && new Date(product.createdAt) >= new Date(since));
}

async function markProductsForMarketplaceRecheck(tx, service, { eventId, now }) {
  const since = await nonEligibleSince(tx, service);
  const products = await tx.product.findMany({
    where: { serviceId: service.id, moderationStatus: { in: ["APPROVED", "PENDING"] } },
    select: { id: true, moderationStatus: true, aiModeration: true, createdAt: true },
  });
  const ids = [];
  for (const product of products.filter((p) => needsMarketplaceRecheck(p, since))) {
    const ai = product.aiModeration && typeof product.aiModeration === "object" ? product.aiModeration : {};
    await tx.product.update({
      where: { id: product.id },
      data: {
        moderationStatus: "PENDING",
        aiModeration: {
          ...ai,
          marketplaceRecheck: {
            requestedAt: now.toISOString(),
            eventId,
            previousStatus: product.moderationStatus,
            previousPolicy: normalizeModerationPolicy(ai.policy),
          },
        },
      },
    });
    ids.push(product.id);
  }
  return ids;
}

/** După tranzacție: moderarea AI după politica marketplace (coadă sau sincron); altfel rămân la Admin. */
async function runMarketplaceRecheck(db, productIds, env = process.env) {
  if (!productIds.length || !isProductAiModerationEnabled(env)) return { mode: "admin" };
  if (await shouldQueueModeration(db, env).catch(() => false)) {
    for (const id of productIds) {
      const product = await db.product.findUnique({ where: { id } });
      if (product) await enqueueModerationJob(db, { product, reason: "marketplace", env });
    }
    kickProductModerationWorker();
    return { mode: "queue" };
  }
  // fără coadă: în fundal, secvențial (moderateSavedProduct nu aruncă)
  setImmediate(async () => {
    for (const id of productIds) {
      const product = await db.product.findUnique({ where: { id } }).catch(() => null);
      if (product) await moderateSavedProduct({ prisma: db, product, previous: product.aiModeration || null, env });
    }
  });
  return { mode: "background" };
}

/* ---------------- schimbări Admin ---------------- */

/**
 * Admin schimbă statusul unui magazin. Motiv obligatoriu; istoric; cache-urile publice golite.
 */
export async function changeStoreMarketplaceStatus({ db = defaultPrisma, serviceId, toStatus, reason, actor, now = new Date(), env = process.env }) {
  requireSupported();
  requireAdmin(actor);
  if (!MARKETPLACE_STATUSES.includes(toStatus)) {
    throw new MarketplaceEligibilityError(400, "invalid_status", "Status de eligibilitate invalid.", { fields: { status: "Alege un status." } });
  }
  const text = cleanReason(reason);

  const result = await db.$transaction(async (tx) => {
    const service = await tx.vendorService.findUnique({
      where: { id: String(serviceId || "") },
      select: {
        id: true,
        vendorId: true,
        marketplaceStatus: true,
        createdAt: true,
        ...storeActivityDomainSelect(),
        vendor: { select: { activityDomain: true } },
      },
    });
    if (!service) throw new MarketplaceEligibilityError(404, "store_not_found", "Magazinul nu a fost găsit.");
    // magazin „Alt domeniu” (al lui sau, dacă lipsește, al contului): rămâne exclusiv independent
    if (effectiveStoreDomain(service) === "OTHER" && toStatus !== OTHER_DOMAIN_STORE_STATUS) {
      throw new MarketplaceEligibilityError(
        409,
        "activity_domain_other",
        "Magazinul este clasificat „Alt domeniu de activitate”: nu poate intra în marketplace. Schimbă mai întâi domeniul de activitate al magazinului (sau al furnizorului), cu motiv."
      );
    }
    if (service.marketplaceStatus === toStatus) {
      throw new MarketplaceEligibilityError(409, "no_change", "Magazinul are deja acest status.");
    }

    // condiționat de statusul citit: o schimbare concurentă nu e suprascrisă în tăcere
    const { count } = await tx.vendorService.updateMany({
      where: { id: service.id, marketplaceStatus: service.marketplaceStatus },
      data: { marketplaceStatus: toStatus, marketplaceStatusChangedAt: now, marketplaceStatusChangedById: actor.userId },
    });
    if (count !== 1) throw new MarketplaceEligibilityError(409, "concurrent_change", "Statusul a fost schimbat între timp. Reîncarcă pagina.");

    const event = await tx.marketplaceEligibilityEvent.create({
      data: {
        vendorId: service.vendorId,
        serviceId: service.id,
        action: ELIGIBILITY_ACTIONS.STORE_STATUS_CHANGE,
        fromValue: service.marketplaceStatus,
        toValue: toStatus,
        reason: text,
        actorUserId: actor.userId,
        actorRole: "ADMIN",
        createdAt: now,
      },
    });

    let recheckIds = [];
    if (toStatus === "ELIGIBLE") {
      recheckIds = await markProductsForMarketplaceRecheck(tx, service, { eventId: event.id, now });
      if (recheckIds.length) {
        await tx.marketplaceEligibilityEvent.create({
          data: {
            vendorId: service.vendorId,
            serviceId: service.id,
            action: ELIGIBILITY_ACTIONS.PRODUCTS_RECHECK,
            fromValue: null,
            toValue: "PENDING",
            reason: "Re-verificare după regulile marketplace la intrarea magazinului în marketplace.",
            actorUserId: actor.userId,
            actorRole: "ADMIN",
            details: { productIds: recheckIds.slice(0, 500), count: recheckIds.length, statusEventId: event.id },
            createdAt: now,
          },
        });
      }
    }
    return { service, event, recheckIds };
  });

  notifyMarketplaceVisibilityChange({ serviceId: result.service.id, vendorId: result.service.vendorId, toStatus });
  const recheck = await runMarketplaceRecheck(db, result.recheckIds, env).catch((error) => {
    console.error("[marketplace] re-verificarea produselor nu a pornit:", error?.message || error);
    return { mode: "admin" };
  });

  return {
    serviceId: result.service.id,
    fromStatus: result.service.marketplaceStatus,
    toStatus,
    eventId: result.event.id,
    productsRechecked: result.recheckIds.length,
    recheckMode: result.recheckIds.length ? recheck.mode : null,
  };
}

/**
 * Admin confirmă / schimbă domeniul de activitate al furnizorului. Afectează DOAR magazinele noi
 * (default-ul lor); magazinele existente se schimbă separat, explicit.
 */
export async function changeVendorActivityDomain({ db = defaultPrisma, vendorId, toDomain, reason, actor, now = new Date() }) {
  requireSupported();
  requireAdmin(actor);
  if (!ACTIVITY_DOMAINS.includes(toDomain)) {
    throw new MarketplaceEligibilityError(400, "invalid_domain", "Domeniu de activitate invalid.", { fields: { domain: "Alege domeniul." } });
  }
  const text = cleanReason(reason);
  return db.$transaction(async (tx) => {
    const vendor = await tx.vendor.findUnique({ where: { id: String(vendorId || "") }, select: { id: true, activityDomain: true, activityDomainConfirmedAt: true } });
    if (!vendor) throw new MarketplaceEligibilityError(404, "vendor_not_found", "Furnizorul nu a fost găsit.");
    if (vendor.activityDomain === toDomain && vendor.activityDomainConfirmedAt) {
      throw new MarketplaceEligibilityError(409, "no_change", "Domeniul este deja confirmat cu această valoare.");
    }
    // magazinele EXISTENTE fără domeniu propriu își păstrează domeniul de până acum (schimbarea contului
    // afectează doar magazinele noi); doar coloana nouă, fără altă modificare a magazinelor
    let pinned = 0;
    if (storeActivityDomainSupported() && vendor.activityDomain !== toDomain) {
      const res = await tx.vendorService.updateMany({
        where: { vendorId: vendor.id, activityDomain: null },
        data: { activityDomain: vendor.activityDomain },
      });
      pinned = res?.count || 0;
    }
    await tx.vendor.update({
      where: { id: vendor.id },
      data: { activityDomain: toDomain, activityDomainConfirmedAt: now, activityDomainConfirmedById: actor.userId },
    });
    const event = await tx.marketplaceEligibilityEvent.create({
      data: {
        vendorId: vendor.id,
        action: ELIGIBILITY_ACTIONS.ACTIVITY_DOMAIN_CHANGE,
        fromValue: vendor.activityDomain,
        toValue: toDomain,
        reason: text,
        actorUserId: actor.userId,
        actorRole: "ADMIN",
        createdAt: now,
      },
    });
    return { vendorId: vendor.id, fromDomain: vendor.activityDomain, toDomain, eventId: event.id, storesKeptOnPreviousDomain: pinned };
  });
}

/**
 * Admin schimbă domeniul de activitate AL UNUI MAGAZIN (null = ca al contului). Motiv obligatoriu, istoric.
 * Dacă magazinul devine „Alt domeniu”, iese din marketplace în aceeași tranzacție (INDEPENDENT_ONLY,
 * cu propriul eveniment). Revenirea la handmade NU îl readuce automat în marketplace: statusul se
 * schimbă separat (cu re-verificarea produselor). Celelalte magazine ale furnizorului nu sunt atinse.
 */
export async function changeStoreActivityDomain({ db = defaultPrisma, serviceId, toDomain, reason, actor, now = new Date() }) {
  requireSupported();
  requireAdmin(actor);
  if (!storeActivityDomainSupported()) {
    throw new MarketplaceEligibilityError(503, "store_domain_migration_pending", "Clasificarea per magazin nu este încă disponibilă (migrația bazei de date nu este aplicată).");
  }
  const next = toDomain === null || toDomain === "INHERIT" ? null : toDomain;
  if (next !== null && !ACTIVITY_DOMAINS.includes(next)) {
    throw new MarketplaceEligibilityError(400, "invalid_domain", "Domeniu de activitate invalid.", { fields: { domain: "Alege domeniul." } });
  }
  const text = cleanReason(reason);
  const result = await db.$transaction(async (tx) => {
    const service = await tx.vendorService.findUnique({
      where: { id: String(serviceId || "") },
      select: { id: true, vendorId: true, marketplaceStatus: true, activityDomain: true, vendor: { select: { activityDomain: true } } },
    });
    if (!service) throw new MarketplaceEligibilityError(404, "store_not_found", "Magazinul nu a fost găsit.");
    if ((service.activityDomain || null) === next) throw new MarketplaceEligibilityError(409, "no_change", "Magazinul are deja acest domeniu.");
    const { count } = await tx.vendorService.updateMany({
      where: { id: service.id, activityDomain: service.activityDomain ?? null },
      data: { activityDomain: next },
    });
    if (count !== 1) throw new MarketplaceEligibilityError(409, "concurrent_change", "Magazinul a fost schimbat între timp. Reîncarcă pagina.");
    const event = await tx.marketplaceEligibilityEvent.create({
      data: {
        vendorId: service.vendorId,
        serviceId: service.id,
        action: ELIGIBILITY_ACTIONS.STORE_ACTIVITY_DOMAIN_CHANGE,
        fromValue: service.activityDomain || "INHERIT",
        toValue: next || "INHERIT",
        reason: text,
        actorUserId: actor.userId,
        actorRole: "ADMIN",
        createdAt: now,
      },
    });
    let statusChanged = false;
    const effective = effectiveStoreDomain({ activityDomain: next }, service.vendor);
    if (effective === "OTHER" && service.marketplaceStatus !== OTHER_DOMAIN_STORE_STATUS) {
      await tx.vendorService.update({
        where: { id: service.id },
        data: { marketplaceStatus: OTHER_DOMAIN_STORE_STATUS, marketplaceStatusChangedAt: now, marketplaceStatusChangedById: actor.userId },
      });
      await tx.marketplaceEligibilityEvent.create({
        data: {
          vendorId: service.vendorId,
          serviceId: service.id,
          action: ELIGIBILITY_ACTIONS.STORE_STATUS_CHANGE,
          fromValue: service.marketplaceStatus,
          toValue: OTHER_DOMAIN_STORE_STATUS,
          reason: `Automat: magazinul a fost clasificat „Alt domeniu de activitate”. ${text}`.slice(0, REASON_MAX),
          actorUserId: actor.userId,
          actorRole: "ADMIN",
          createdAt: now,
        },
      });
      statusChanged = true;
    }
    return { service, event, effective, statusChanged };
  });
  if (result.statusChanged) {
    notifyMarketplaceVisibilityChange({ serviceId: result.service.id, vendorId: result.service.vendorId, toStatus: OTHER_DOMAIN_STORE_STATUS });
  }
  return {
    serviceId: result.service.id,
    fromDomain: result.service.activityDomain || null,
    toDomain: next,
    effectiveDomain: result.effective,
    marketplaceStatus: result.statusChanged ? OTHER_DOMAIN_STORE_STATUS : result.service.marketplaceStatus,
    eventId: result.event.id,
  };
}

/**
 * PREGĂTIT (fără rută de vânzător încă): cererea furnizorului de evaluare pentru marketplace.
 * Doar înregistrează cererea în istoric; NU schimbă statusul și nu aprobă nimic automat.
 */
export async function requestMarketplaceReview({ db = defaultPrisma, serviceId, vendorUserId, message, now = new Date() }) {
  requireSupported();
  const text = cleanReason(message);
  const service = await db.vendorService.findUnique({
    where: { id: String(serviceId || "") },
    select: { id: true, vendorId: true, marketplaceStatus: true, vendor: { select: { userId: true } } },
  });
  if (!service || service.vendor?.userId !== vendorUserId) {
    throw new MarketplaceEligibilityError(404, "store_not_found", "Magazinul nu a fost găsit.");
  }
  if (service.marketplaceStatus === "ELIGIBLE") {
    throw new MarketplaceEligibilityError(409, "already_eligible", "Magazinul este deja în marketplace.");
  }
  const event = await db.marketplaceEligibilityEvent.create({
    data: {
      vendorId: service.vendorId,
      serviceId: service.id,
      action: ELIGIBILITY_ACTIONS.REVIEW_REQUESTED,
      fromValue: service.marketplaceStatus,
      toValue: null,
      reason: text,
      actorUserId: vendorUserId,
      actorRole: "VENDOR",
      createdAt: now,
    },
  });
  return { eventId: event.id, status: service.marketplaceStatus };
}

/* ---------------- citire Admin ---------------- */

const PAGE_MAX = 100;

/** Lista pentru pagina Admin „Marketplace și magazine”, cu filtre. */
export async function listMarketplaceStores({ db = defaultPrisma, query = {} }) {
  requireSupported();
  const take = Math.min(PAGE_MAX, Math.max(1, Number(query.limit) || 50));
  const page = Math.max(1, Number(query.page) || 1);
  const q = String(query.q || "").trim().slice(0, 120);

  const serviceWhere = { type: { is: { code: "products" } } };
  if (MARKETPLACE_STATUSES.includes(query.status)) serviceWhere.marketplaceStatus = query.status;
  if (["DRAFT", "ACTIVE", "INACTIVE"].includes(query.serviceStatus)) serviceWhere.status = query.serviceStatus;
  if (query.published === "yes") serviceWhere.independentStore = { is: { status: "PUBLISHED" } };
  const and = [];
  if (query.published === "no") and.push({ OR: [{ independentStore: { is: null } }, { independentStore: { is: { status: { not: "PUBLISHED" } } } }] });

  const vendorWhere = {};
  if (ACTIVITY_DOMAINS.includes(query.domain)) vendorWhere.activityDomain = query.domain;
  if (query.confirmed === "yes") vendorWhere.activityDomainConfirmedAt = { not: null };
  if (query.confirmed === "no") vendorWhere.activityDomainConfirmedAt = null;
  if (query.mixed === "yes") {
    vendorWhere.AND = [
      { services: { some: { marketplaceStatus: "ELIGIBLE", type: { is: { code: "products" } } } } },
      { services: { some: { marketplaceStatus: { not: "ELIGIBLE" }, type: { is: { code: "products" } } } } },
    ];
  }
  // căutare: magazinul însuși (nume / adresă web) sau furnizorul (nume / email)
  if (q) {
    const has = { contains: q, mode: "insensitive" };
    and.push({
      OR: [
        { title: has },
        { profile: { is: { displayName: has } } },
        { profile: { is: { slug: has } } },
        { vendor: { is: { displayName: has } } },
        { vendor: { is: { email: has } } },
      ],
    });
  }
  const where = {
    ...serviceWhere,
    ...(Object.keys(vendorWhere).length ? { vendor: { is: vendorWhere } } : {}),
    ...(and.length ? { AND: and } : {}),
  };

  const [total, rows] = await Promise.all([
    db.vendorService.count({ where }),
    db.vendorService.findMany({
      where,
      orderBy: [{ vendorId: "asc" }, { createdAt: "asc" }],
      skip: (page - 1) * take,
      take,
      select: {
        id: true,
        title: true,
        status: true,
        isActive: true,
        createdAt: true,
        marketplaceStatus: true,
        marketplaceStatusChangedAt: true,
        ...storeActivityDomainSelect(),
        profile: { select: { displayName: true, slug: true } },
        independentStore: { select: { id: true, status: true, publishedAt: true } },
        domains: { select: { hostname: true, techStatus: true, publicationApprovedAt: true } },
        _count: { select: { products: true } },
        vendor: {
          select: {
            id: true,
            displayName: true,
            email: true,
            isActive: true,
            activityDomain: true,
            activityDomainConfirmedAt: true,
            onboardingChoice: { select: { businessDomain: true } },
            subscriptions: {
              where: { status: { in: ["active", "canceled_at_period_end"] } },
              orderBy: { createdAt: "desc" },
              take: 1,
              select: { status: true, plan: { select: { code: true, name: true } } },
            },
            _count: { select: { services: true } },
          },
        },
      },
    }),
  ]);

  return { total, page, limit: take, items: rows.map(serializeStoreRow) };
}

function serializeStoreRow(row) {
  const vendor = row.vendor || {};
  const sub = vendor.subscriptions?.[0] || null;
  return {
    serviceId: row.id,
    storeName: row.profile?.displayName || row.title || "Magazin fără nume",
    slug: row.profile?.slug || null,
    serviceStatus: row.status,
    isActive: row.isActive,
    createdAt: row.createdAt,
    productsCount: row._count?.products ?? 0,
    marketplaceStatus: row.marketplaceStatus,
    marketplaceStatusChangedAt: row.marketplaceStatusChangedAt,
    // domeniul magazinului (null = ca al contului) și cel efectiv; disponibil = migrația aplicată
    storeActivityDomain: row.activityDomain ?? null,
    effectiveActivityDomain: effectiveStoreDomain(row, vendor),
    storeActivityDomainAvailable: storeActivityDomainSupported(),
    independentStore: row.independentStore
      ? {
          status: row.independentStore.status,
          publishedAt: row.independentStore.publishedAt,
        }
      : null,
    domains: (row.domains || []).map((d) => ({ hostname: d.hostname, techStatus: d.techStatus, approved: Boolean(d.publicationApprovedAt) })),
    vendor: {
      id: vendor.id,
      name: vendor.displayName || null,
      email: vendor.email || null,
      isActive: vendor.isActive,
      // declarat în onboarding (informativ; nu decide singur eligibilitatea)
      declaredDomain: vendor.onboardingChoice?.businessDomain || null,
      activityDomain: vendor.activityDomain,
      activityDomainConfirmedAt: vendor.activityDomainConfirmedAt,
      storesCount: vendor._count?.services ?? 0,
      subscription: sub ? { status: sub.status, planCode: sub.plan?.code || null, planName: sub.plan?.name || null } : null,
    },
  };
}

/** Istoricul unui furnizor (toate magazinele) sau al unui magazin. */
export async function listEligibilityEvents({ db = defaultPrisma, vendorId, serviceId, limit = 100 }) {
  requireSupported();
  const where = serviceId ? { serviceId: String(serviceId) } : { vendorId: String(vendorId || "") };
  const rows = await db.marketplaceEligibilityEvent.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: Math.min(200, Math.max(1, Number(limit) || 100)),
  });
  return rows.map((r) => ({
    id: r.id,
    vendorId: r.vendorId,
    serviceId: r.serviceId,
    action: r.action,
    fromValue: r.fromValue,
    toValue: r.toValue,
    reason: r.reason,
    actorUserId: r.actorUserId,
    actorRole: r.actorRole,
    details: r.details || null,
    createdAt: r.createdAt,
  }));
}

/* ---------------- onboarding ---------------- */

/**
 * Declarația din onboarding poate DOAR restrânge: „other” -> Vendor.activityDomain = OTHER (magazinele
 * NOI pornesc exclusiv independente). Nu schimbă magazinele existente și nu poate readuce furnizorul la
 * handmade (asta o face doar Admin). Înainte de migrație: nimic. Nu aruncă (alegerea e deja salvată).
 */
export async function applyDeclaredActivityDomain(db, vendorId, businessDomain) {
  if (!marketplaceFieldsSupported() || businessDomain !== "other" || !vendorId) return { changed: false };
  try {
    const vendor = await db.vendor.findUnique({ where: { id: String(vendorId) }, select: { id: true, activityDomain: true, userId: true } });
    if (!vendor || vendor.activityDomain === "OTHER") return { changed: false };
    await db.$transaction([
      db.vendor.update({ where: { id: vendor.id }, data: { activityDomain: "OTHER" } }),
      db.marketplaceEligibilityEvent.create({
        data: {
          vendorId: vendor.id,
          action: ELIGIBILITY_ACTIONS.ACTIVITY_DOMAIN_CHANGE,
          fromValue: vendor.activityDomain,
          toValue: "OTHER",
          reason: "Declarat de furnizor în onboarding („Alt domeniu de activitate”).",
          actorUserId: vendor.userId || "vendor",
          actorRole: "VENDOR",
        },
      }),
    ]);
    return { changed: true };
  } catch (error) {
    console.error("[marketplace] domeniul declarat nu a putut fi aplicat:", error?.message || error);
    return { changed: false };
  }
}
