// backend/src/services/storefront/storefrontSite.js
//
// Cele două intrări în același magazin independent:
//
//  - PUBLIC  (publicStorefront): domeniul -> magazin, DOAR versiunea publicată. Rezolvarea domeniului
//    (conectat + aprobat + neexpirat; simularea blocată în producție) și a dreptului de publicare rămân
//    exclusiv în domainService.resolveStoreByHost / independentStoreService.resolvePublicStore;
//  - PRIVAT  (previewStorefront): proprietarul autentificat -> CIORNA salvată a propriului magazin, fără
//    domeniu și indiferent de plan sau de publicare. Nu e accesibilă altcuiva (404 pentru magazin străin).
//
// Designul (configurația) aparține magazinului (IndependentStore.serviceId), nu domeniului: domeniul doar
// indică spre magazin. Schimbarea / deconectarea domeniului nu atinge configurația, iar previzualizarea nu
// depinde deloc de existența lui.

import { prisma as defaultPrisma } from "../../db.js";
import { resolveStoreByHost } from "../domains/domainService.js";
// adresa individuală Artfest (<slug>.<sufix>) + domeniile proprii, aceeași regulă de publicare
import { artfestAddressFor, resolveStorefrontHost } from "./artfestStoreAddress.js";
import { StoreBuilderError, loadOwnSiteDraft, publicNavigation, storeBuilderAccess } from "../storeBuilder/independentStoreService.js";
import { showPlatformCredit } from "../storeBuilder/publishRight.js";
import { loadStoreCustomizationRights } from "../storeCategories/storeCategoryService.js";
import { visibleCategoryIds } from "../../lib/storeBuilder/navigation.js";
import { storefrontCategoryTree } from "./storefrontCatalog.js";

/**
 * @returns {{ state: "live", canonicalHost, store, config, version, publishedAt, service, categories }
 *         | { state: "suspended", canonicalHost } | { state: "unknown" }}
 */
export async function publicStorefront({ host, db = defaultPrisma, env = process.env, now = new Date(), resolve = resolveStorefrontHost }) {
  const result = await resolve({ db, host, env, now });
  if (result.state !== "live") return result;

  const serviceId = result.store?.serviceId;
  const service = serviceId
    ? await db.vendorService.findUnique({ where: { id: String(serviceId) }, select: { id: true, vendorId: true } })
    : null;
  if (!service) return { state: "unknown" };

  const categories = await storefrontCategoryTree(service.id, { db, canCustomize: result.canCustomizeMenu === true });
  return {
    state: "live",
    canonicalHost: result.canonicalHost,
    // adresa Artfest a unui magazin cu domeniu propriu live: vizitatorul e trimis spre domeniu
    redirectTo: result.redirectTo || null,
    artfestHost: result.artfestHost || null,
    store: result.store,
    config: result.config,
    version: result.version,
    publishedAt: result.publishedAt,
    service,
    categories,
    platformCredit: result.platformCredit !== false,
  };
}

/**
 * „Accesează site-ul public” (doar proprietarul): domeniul prin care magazinul e EFECTIV public acum. Aceeași
 * regulă ca un vizitator (resolveStoreByHost): conectat + aprobat + neexpirat + versiune publicată + drept de
 * publicare; simularea nu servește niciodată în producție. Doar citire; null = încă nepublic.
 * @returns {Promise<{ hostname: string, simulated: boolean } | null>}
 */
export async function ownPublicSite({ vendorId, serviceId, db = defaultPrisma, env = process.env, now = new Date(), resolve = resolveStoreByHost }) {
  const { service } = await loadOwnSiteDraft({ vendorId, serviceId, db }); // 404 pentru magazin străin
  if (!db.vendorDomain?.findMany) return null;
  let domains = [];
  try {
    domains = await db.vendorDomain.findMany({
      where: { serviceId: service.id, techStatus: "CONNECTED", publicationApprovedAt: { not: null } },
      select: { hostname: true, provider: true },
      orderBy: { createdAt: "asc" },
      take: 5,
    });
  } catch (error) {
    if (error?.code === "P2021" || error?.code === "P2022") return null; // tabelele domeniilor lipsesc
    throw error;
  }
  for (const d of domains) {
    const result = await resolve({ db, host: d.hostname, env, now });
    if (result.state === "live" && result.store?.serviceId === service.id) {
      return { hostname: result.canonicalHost, simulated: d.provider !== "vercel" };
    }
  }
  // fără domeniu propriu live: adresa individuală Artfest (dacă e activată), cu aceeași regulă de publicare
  const artfestHost = artfestAddressFor(service.profile?.slug, env);
  if (artfestHost) {
    const result = await resolveStorefrontHost({ db, host: artfestHost, env, now });
    if (result?.state === "live" && result.store?.serviceId === service.id) return { hostname: artfestHost, simulated: false, artfestAddress: true };
  }
  return null;
}

/** Ciorna salvată, cu aceleași reguli de afișare ca versiunea publică (meniu fără categorii ascunse etc.). */
export async function previewStorefront({ vendorId, serviceId, db = defaultPrisma, now = new Date(), resolveRights }) {
  const { service, store, site } = await loadOwnSiteDraft({ vendorId, serviceId, db });
  if (!site?.draftConfig) {
    throw new StoreBuilderError(404, "site_not_configured", "Alege întâi un șablon pentru magazinul tău online.");
  }
  const [{ canCustomizeStoreMenu }, access] = await Promise.all([
    loadStoreCustomizationRights(vendorId, { db, now, resolveRights }),
    storeBuilderAccess(vendorId, { db, now }).catch(() => ({ canHidePlatformCredit: false, canSaveDesign: false })),
  ]);
  const categories = await storefrontCategoryTree(service.id, { db, canCustomize: canCustomizeStoreMenu });
  return {
    service,
    store,
    categories,
    platformCredit: showPlatformCredit(access.canHidePlatformCredit, site.draftConfig),
    config: {
      ...site.draftConfig,
      navigation: publicNavigation(site.draftConfig, canCustomizeStoreMenu, visibleCategoryIds(categories)),
    },
    draft: {
      revision: site.draftRevision,
      updatedAt: site.draftUpdatedAt,
      published: site.status === "PUBLISHED",
      // Basic: previzualizarea poate arăta designul păstrat doar în browser (nesalvat pe server)
      canSaveDesign: access.canSaveDesign === true,
    },
  };
}
