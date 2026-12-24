// backend/src/lib/marketplaceVisibility.js
//
// SURSA UNICĂ a eligibilității pentru marketplace-ul Artfest (catalog, căutare, AI, homepage, colecții,
// campanii, feeduri, sitemap, pagini publice, coș, checkout, cereri, programe Artfest).
//
// Eligibilitatea e PE MAGAZIN (VendorService.marketplaceStatus), nu pe furnizor:
//   ELIGIBLE         apare în marketplace (produsele trec în continuare prin moderare);
//   INDEPENDENT_ONLY doar magazin independent: niciodată în marketplace;
//   PENDING_REVIEW   a cerut intrarea; până la decizia Admin = ca INDEPENDENT_ONLY.
// PLUS preferința furnizorului (VendorService.marketplaceOptOut, Pro / Business): un magazin ELIGIBLE apare în
// marketplace DOAR dacă furnizorul nu a ales să nu participe. Preferința nu schimbă decizia Admin și nu poate
// face vizibil un magazin neeligibil. Funcțiile de mai jos aplică ambele condiții; isMarketplaceEligibleByAdmin
// citește DOAR decizia Admin (Târg, Secret Santa - neafectate de preferința online).
// Domeniul de activitate al furnizorului (Vendor.activityDomain / onboarding) NU decide vizibilitatea:
// stabilește doar statusul implicit al magazinelor NOI (services/marketplace/marketplaceEligibility.js).
//
// Compatibilitate: până la migrația 20261213120000_marketplace_eligibility + `prisma generate`, clientul
// nu cunoaște câmpul => regula se reduce la cea de azi (toate magazinele existente sunt ELIGIBLE implicit).

import { EventEmitter } from "node:events";
import { Prisma } from "@prisma/client";

export const MARKETPLACE_STATUSES = Object.freeze(["ELIGIBLE", "INDEPENDENT_ONLY", "PENDING_REVIEW"]);
export const MARKETPLACE_STATUS_LABELS = Object.freeze({
  ELIGIBLE: "Eligibil pentru marketplace",
  INDEPENDENT_ONLY: "Exclusiv magazin independent",
  PENDING_REVIEW: "Evaluare pentru marketplace în curs",
});
export const ACTIVITY_DOMAINS = Object.freeze(["HANDMADE_EVENTS", "OTHER"]);
export const ACTIVITY_DOMAIN_LABELS = Object.freeze({
  HANDMADE_EVENTS: "Handmade și evenimente",
  OTHER: "Alt domeniu de activitate",
});

/* ---------- compatibilitate cu clientul Prisma ---------- */

let supported = null;

/** Clientul Prisma generat cunoaște VendorService.marketplaceStatus. */
export function marketplaceFieldsSupported() {
  if (supported === null) {
    try {
      const model = Prisma.dmmf?.datamodel?.models?.find((m) => m.name === "VendorService");
      supported = Boolean(model?.fields?.some((f) => f.name === "marketplaceStatus"));
    } catch {
      supported = false;
    }
  }
  return supported;
}

/** Doar pentru teste (client Prisma generat separat). */
export function setMarketplaceFieldsSupportedForTests(value) {
  supported = value === null ? null : Boolean(value);
}

let storeDomainSupported = null;

/**
 * Clientul Prisma cunoaște VendorService.activityDomain (migrația 20261224120000_store_activity_domain).
 * Înainte: clasificarea rămâne la nivel de cont (comportamentul de azi).
 */
export function storeActivityDomainSupported() {
  if (!marketplaceFieldsSupported()) return false;
  if (storeDomainSupported === null) {
    try {
      const model = Prisma.dmmf?.datamodel?.models?.find((m) => m.name === "VendorService");
      storeDomainSupported = Boolean(model?.fields?.some((f) => f.name === "activityDomain"));
    } catch {
      storeDomainSupported = false;
    }
  }
  return storeDomainSupported;
}

/** Doar pentru teste. */
export function setStoreActivityDomainSupportedForTests(value) {
  storeDomainSupported = value === null ? null : Boolean(value);
}

/** Selecția câmpului de domeniu al magazinului (gol înainte de migrație). */
export function storeActivityDomainSelect() {
  return storeActivityDomainSupported() ? { activityDomain: true } : {};
}

/** Domeniul efectiv al magazinului: al magazinului dacă e setat, altfel al contului. */
export function effectiveStoreDomain(service, vendor = service?.vendor) {
  return service?.activityDomain || vendor?.activityDomain || "HANDMADE_EVENTS";
}

let optOutSupported = null;

/**
 * Clientul Prisma cunoaște VendorService.marketplaceOptOut (migrația 20261217140000_marketplace_participation).
 * Înainte: nicio preferință => vizibilitatea de azi (doar marketplaceStatus).
 */
export function marketplaceOptOutSupported() {
  if (!marketplaceFieldsSupported()) return false;
  if (optOutSupported === null) {
    try {
      const model = Prisma.dmmf?.datamodel?.models?.find((m) => m.name === "VendorService");
      optOutSupported = Boolean(model?.fields?.some((f) => f.name === "marketplaceOptOut"));
    } catch {
      optOutSupported = false;
    }
  }
  return optOutSupported;
}

/** Doar pentru teste. */
export function setMarketplaceOptOutSupportedForTests(value) {
  optOutSupported = value === null ? null : Boolean(value);
}

/** Magazinul a ales să nu participe (câmp lipsă / neselectat => nu se presupune o alegere). */
const optedOut = (service) => marketplaceOptOutSupported() && service?.marketplaceOptOut !== false;

/* ---------- reguli Prisma ---------- */

/** Clauza de eligibilitate propriu-zisă (de adăugat lângă condițiile existente ale magazinului). */
export function marketplaceEligibleClause() {
  if (!marketplaceFieldsSupported()) return {};
  return marketplaceOptOutSupported() ? { marketplaceStatus: "ELIGIBLE", marketplaceOptOut: false } : { marketplaceStatus: "ELIGIBLE" };
}

/**
 * Magazin vizibil în marketplace: activ, publicat (ACTIVE), furnizor activ, ELIGIBLE.
 * `type`: codul tipului de serviciu (implicit „products”); null = orice tip.
 */
export function marketplaceServiceWhere({ type = "products" } = {}) {
  return {
    isActive: true,
    status: "ACTIVE",
    vendor: { is: { isActive: true } },
    ...(type ? { type: { is: { code: type } } } : {}),
    ...marketplaceEligibleClause(),
  };
}

/** Produs vizibil în marketplace (aprobat, activ, neascuns) dintr-un magazin vizibil. */
export function marketplaceProductWhere(extra = {}, { type = "products" } = {}) {
  return {
    isActive: true,
    isHidden: false,
    moderationStatus: "APPROVED",
    ...extra,
    service: { is: marketplaceServiceWhere({ type }) },
  };
}

/** Furnizor cu cel puțin un magazin vizibil în marketplace (artizanul săptămânii, liste, programe). */
export function marketplaceVendorWhere({ type = "products" } = {}) {
  return { isActive: true, services: { some: marketplaceServiceWhere({ type }) } };
}

/**
 * DOAR condiția nouă pe furnizor (cel puțin un magazin eligibil), fără alte condiții: pentru filtrele
 * existente care trebuie să rămână identice înainte de migrație. Înainte de migrație: {}.
 */
export function marketplaceVendorEligibleClause() {
  return marketplaceFieldsSupported() ? { services: { some: marketplaceEligibleClause() } } : {};
}

/** Doar statusul de eligibilitate, pentru select-uri existente (gol înainte de migrație). */
export function marketplaceStatusSelect() {
  if (!marketplaceFieldsSupported()) return {};
  return marketplaceOptOutSupported() ? { marketplaceStatus: true, marketplaceOptOut: true } : { marketplaceStatus: true };
}

/** Câmpurile de selectat pentru isMarketplaceService. */
export function marketplaceServiceSelect() {
  return {
    isActive: true,
    status: true,
    ...marketplaceStatusSelect(),
    vendor: { select: { isActive: true } },
    type: { select: { code: true } },
  };
}

/** Același lucru, pentru un rând deja încărcat. Câmp neselectat => NU (fail-closed). */
export function isMarketplaceService(service, { type = "products" } = {}) {
  if (!service || service.isActive !== true || service.status !== "ACTIVE") return false;
  if (service.vendor && service.vendor.isActive !== true) return false;
  if (type && service.type && service.type.code !== type) return false;
  if (!marketplaceFieldsSupported()) return true;
  return service.marketplaceStatus === "ELIGIBLE" && !optedOut(service);
}

/** Statusul + preferința (fără activ / publicat): ex. coșul, pagini publice, homepage. */
export function isMarketplaceEligibleStatus(service) {
  if (!marketplaceFieldsSupported()) return true;
  return service?.marketplaceStatus === "ELIGIBLE" && !optedOut(service);
}

/**
 * DOAR decizia Admin (fără preferința furnizorului): programele fizice / interne care nu sunt vitrina
 * online (Târg, Secret Santa) - comportamentul lor rămâne exact cel de azi.
 */
export function isMarketplaceEligibleByAdmin(service) {
  if (!marketplaceFieldsSupported()) return true;
  return service?.marketplaceStatus === "ELIGIBLE";
}

export function isMarketplaceProduct(product, opts) {
  return Boolean(
    product &&
      product.isActive === true &&
      product.isHidden !== true &&
      product.moderationStatus === "APPROVED" &&
      isMarketplaceService(product.service, opts)
  );
}

/* ---------- categoria marketplace ---------- */

/**
 * Categoria marketplace e obligatorie, cu excepția magazinelor EXCLUSIV independente (vor avea
 * categoriile proprii ale magazinului - StoreCategory, odată cu Storefront). Înainte de migrație /
 * status necunoscut: obligatorie (regula de azi).
 */
export function marketplaceCategoryRequired(service) {
  if (!marketplaceFieldsSupported()) return true;
  return service?.marketplaceStatus !== "INDEPENDENT_ONLY";
}

/* ---------- verificări după id (rute publice care primesc doar id-ul) ---------- */

/**
 * Produsul aparține unui magazin eligibil marketplace. Produs inexistent => true (ruta își păstrează
 * propriul 404). Nu verifică activ / aprobat: fiecare rută își păstrează regulile existente.
 */
export async function isProductInMarketplaceStore(db, productId) {
  if (!marketplaceFieldsSupported() || !productId) return true;
  const row = await db.product.findUnique({
    where: { id: String(productId) },
    select: { service: { select: marketplaceStatusSelect() } },
  });
  return !row || isMarketplaceEligibleStatus(row.service);
}

/** Același lucru pentru un magazin (VendorService). Inexistent => true (404-ul rutei). */
export async function isServiceInMarketplace(db, serviceId) {
  if (!marketplaceFieldsSupported() || !serviceId) return true;
  const row = await db.vendorService.findUnique({ where: { id: String(serviceId) }, select: marketplaceStatusSelect() });
  return !row || isMarketplaceEligibleStatus(row);
}

/* ---------- SQL direct ---------- */

/** Fragment SQL pentru alias-ul magazinului (ex. s): Prisma.sql, sigur (fără interpolare de text). */
export function marketplaceServiceSql(alias = "s") {
  const a = Prisma.raw(`"${String(alias).replace(/[^A-Za-z0-9_]/g, "")}"`);
  if (!marketplaceFieldsSupported()) return Prisma.sql`${a}."isActive" = true AND ${a}."status" = 'ACTIVE'`;
  return marketplaceOptOutSupported()
    ? Prisma.sql`${a}."isActive" = true AND ${a}."status" = 'ACTIVE' AND ${a}."marketplaceStatus" = 'ELIGIBLE' AND ${a}."marketplaceOptOut" = false`
    : Prisma.sql`${a}."isActive" = true AND ${a}."status" = 'ACTIVE' AND ${a}."marketplaceStatus" = 'ELIGIBLE'`;
}

/* ---------- cache-uri publice ---------- */

const bus = new EventEmitter();
bus.setMaxListeners(50);

/** Rutele cu cache în memorie se abonează: schimbarea eligibilității golește imediat cache-ul. */
export function onMarketplaceVisibilityChange(listener) {
  bus.on("change", listener);
  return () => bus.off("change", listener);
}

export function notifyMarketplaceVisibilityChange(details = {}) {
  bus.emit("change", details);
}
