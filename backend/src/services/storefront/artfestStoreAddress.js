// backend/src/services/storefront/artfestStoreAddress.js
//
// ADRESA INDIVIDUALĂ ARTFEST a unui magazin independent: <slug>.<sufix> (ex. atelier-ana.magazine.artfest.ro),
// separată de profilul din marketplace (/magazin/<slug>) și de domeniul propriu. Reutilizează EXACT regulile
// domeniilor proprii, fără date duplicate:
//   - se servește doar versiunea publicată, doar cu dreptul de publicare activ (resolvePublicStore);
//   - independentă de eligibilitatea în marketplace (un magazin „Alt domeniu” e accesibil aici);
//   - limita planului (Pro: 1 magazin public, Business: 3) se aplică la fel ca la domenii, la servire;
//   - dacă magazinul are un domeniu propriu LIVE, acela e adresa canonică: adresa Artfest redirecționează (301)
//     spre el; până la conectarea domeniului, adresa Artfest e cea canonică;
//   - abonament expirat / magazin depublicat => „suspendat” (503 pentru motoare), nimic nu se șterge.
//
// OPRITĂ implicit: fără STOREFRONT_ARTFEST_HOST_SUFFIX (ex. "magazine.artfest.ro") niciun host nu e tratat
// ca adresă Artfest. Sufixul cere, separat și cu aprobare, DNS wildcard + domeniul wildcard în proiectul
// Vercel al magazinelor (nimic din acestea nu se face din cod).

import { prisma as defaultPrisma } from "../../db.js";
import { planAllowedStoreServices, resolveStoreByHost } from "../domains/domainService.js";
import { MAX_DOMAINS_BY_PLAN } from "../domains/domainRules.js";
import { resolvePublicStore } from "../storeBuilder/independentStoreService.js";

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED = new Set(["www", "api", "admin", "mail", "app", "static", "cdn"]);

/** Sufixul adreselor Artfest (fără punct la capete); null = funcția e oprită. */
export function artfestAddressSuffix(env = process.env) {
  const raw = String(env.STOREFRONT_ARTFEST_HOST_SUFFIX || "")
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "");
  return raw && raw.includes(".") && /^[a-z0-9.-]+$/.test(raw) ? raw : null;
}

/** Eticheta (slug-ul) e utilizabilă ca subdomeniu. */
export const isAddressLabel = (slug) => typeof slug === "string" && LABEL.test(slug) && !RESERVED.has(slug);

/** Adresa Artfest a unui magazin (după slug-ul profilului) sau null. */
export function artfestAddressFor(slug, env = process.env) {
  const suffix = artfestAddressSuffix(env);
  const label = String(slug || "").toLowerCase();
  return suffix && isAddressLabel(label) ? `${label}.${suffix}` : null;
}

/** host -> { slug, hostname } dacă e o adresă Artfest validă; altfel null. */
export function parseArtfestAddress(host, env = process.env) {
  const suffix = artfestAddressSuffix(env);
  if (!suffix) return null;
  const hostname = String(host || "")
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, "")
    .replace(/\.$/, "");
  if (!hostname.endsWith(`.${suffix}`)) return null;
  const label = hostname.slice(0, -(suffix.length + 1));
  if (label.includes(".") || !isAddressLabel(label)) return null;
  return { slug: label, hostname };
}

/** Domeniul propriu prin care magazinul e EFECTIV public acum (aceeași regulă ca un vizitator) sau null. */
async function liveOwnDomain({ db, serviceId, env, now, resolveHost }) {
  if (!db.vendorDomain?.findMany) return null;
  let rows = [];
  try {
    rows = await db.vendorDomain.findMany({
      where: { serviceId, techStatus: "CONNECTED", publicationApprovedAt: { not: null }, expiresAt: { gt: now } },
      select: { hostname: true },
      orderBy: { publicationApprovedAt: "asc" },
      take: 5,
    });
  } catch (error) {
    if (error?.code === "P2021" || error?.code === "P2022") return null;
    throw error;
  }
  for (const row of rows) {
    const result = await resolveHost({ db, host: row.hostname, env, now });
    if (result.state === "live" && result.store?.serviceId === serviceId) return result.canonicalHost;
  }
  return null;
}

/**
 * Limita planului pentru magazinele publice: întâi cele cu domeniu propriu permis (ordinea de la domenii,
 * inclusiv alegerea furnizorului după downgrade), apoi celelalte magazine publicate, în ordinea publicării.
 */
export async function withinArtfestAddressLimit({ db, vendorId, serviceId, planCode, env, now }) {
  const max = MAX_DOMAINS_BY_PLAN[planCode];
  if (!planCode || !max || !vendorId) return true;
  const viaDomains = await planAllowedStoreServices({ db, vendorId, planCode, env, now });
  if (viaDomains.includes(serviceId)) return true;
  if (viaDomains.length >= max) return false;
  const published = await db.independentStore.findMany({
    where: { status: "PUBLISHED", service: { is: { vendorId } } },
    select: { serviceId: true },
    orderBy: [{ publishedAt: "asc" }, { id: "asc" }],
    take: 50,
  });
  const rest = published.map((p) => p.serviceId).filter((id) => !viaDomains.includes(id));
  return rest.slice(0, max - viaDomains.length).includes(serviceId);
}

/**
 * @returns {null}  hostul NU e o adresă Artfest (rezolvarea continuă cu domeniile proprii)
 *   | { state: "unknown" } | { state: "suspended", canonicalHost }
 *   | { state: "live", canonicalHost, artfestHost, redirectTo, store, config, ... }  (forma resolveStoreByHost)
 */
export async function resolveArtfestAddress({ db = defaultPrisma, host, env = process.env, now = new Date(), resolveHost = resolveStoreByHost, resolveStore = resolvePublicStore }) {
  const parsed = parseArtfestAddress(host, env);
  if (!parsed) return null;
  try {
    const profile = await db.serviceProfile.findUnique({
      where: { slug: parsed.slug },
      select: { serviceId: true, service: { select: { vendorId: true, type: { select: { code: true } } } } },
    });
    if (!profile?.serviceId || profile.service?.type?.code !== "products") return { state: "unknown" };

    const result = await resolveStore(profile.serviceId, { db, env, now });
    if (result.state === "suspended") return { state: "suspended", canonicalHost: parsed.hostname };
    if (result.state !== "live") return { state: "unknown" };

    const own = await liveOwnDomain({ db, serviceId: profile.serviceId, env, now, resolveHost });
    if (!own) {
      const allowed = await withinArtfestAddressLimit({ db, vendorId: profile.service.vendorId, serviceId: profile.serviceId, planCode: result.planCode, env, now });
      if (!allowed) return { state: "suspended", canonicalHost: parsed.hostname, reason: "plan_store_limit" };
    }
    return {
      state: "live",
      canonicalHost: own || parsed.hostname,
      artfestHost: parsed.hostname,
      // domeniul propriu e live => adresa Artfest trimite vizitatorul (301) și motoarele spre el
      redirectTo: own || null,
      store: result.store,
      config: result.config,
      version: result.version,
      publishedAt: result.publishedAt,
      canCustomizeMenu: result.canCustomizeMenu,
      platformCredit: result.platformCredit !== false,
    };
  } catch (error) {
    if (error?.code === "P2021" || error?.code === "P2022" || error?.status === 503) return { state: "unknown" };
    throw error;
  }
}

/** Rezolvarea publică unică: adresa Artfest (dacă e cazul), altfel domeniul propriu. */
export async function resolveStorefrontHost(args) {
  return (await resolveArtfestAddress(args)) ?? resolveStoreByHost(args);
}
