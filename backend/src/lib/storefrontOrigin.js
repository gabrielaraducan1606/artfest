// backend/src/lib/storefrontOrigin.js
//
// CORS pentru domeniile proprii ale magazinelor (PROPUNERE implementată, OPRITĂ implicit: STOREFRONT_DOMAIN_CORS=on).
//
// În producție, aplicația magazinului rulează pe domeniul lui (ex. https://atelier.ro) și cheamă /api/...; o
// origine care nu e în CORS_ORIGIN e respinsă azi (403). Regula:
//   - DOAR rutele de care are nevoie magazinul: /api/storefront/* (catalog, coș, checkout, confirmare),
//     /api/upload/customization (fotografiile de personalizare), /api/public/customization-quantity/*;
//   - originea trebuie să fie https://<host> (fără port, fără cale), iar <host> un domeniu CONECTAT + APROBAT +
//     neexpirat al unui magazin LIVE (domainService.resolveStoreByHost: abonament activ, publicat; domeniile
//     simulate nu trec în producție);
//   - fără cookie-uri (Allow-Credentials nu se trimite): rutele magazinului nu folosesc sesiunea Artfest;
//   - rezultatul se păstrează scurt în memorie (60 s), ca să nu interogăm baza la fiecare cerere.
// Originea NU e dovada identității magazinului: rutele rezolvă oricum magazinul din `host` prin aceeași poartă,
// iar comanda verifică produsele, prețurile, stocul și dreptul de a primi comenzi pe server.

export const STOREFRONT_ORIGIN_PATHS = Object.freeze(["/api/storefront/", "/api/upload/customization", "/api/public/customization-quantity/"]);
const CACHE_MS = 60 * 1000;
const MAX_CACHE = 2000;

export function storefrontCorsEnabled(env = process.env) {
  return String(env.STOREFRONT_DOMAIN_CORS || "").toLowerCase() === "on";
}

export function isStorefrontOriginPath(path) {
  const p = String(path || "");
  return STOREFRONT_ORIGIN_PATHS.some((prefix) => (prefix.endsWith("/") ? p.startsWith(prefix) : p === prefix || p.startsWith(`${prefix}/`) || p.startsWith(`${prefix}?`)));
}

/** https://host (fără port / cale / credențiale) -> host; altfel null. */
export function originHost(origin) {
  try {
    const url = new URL(String(origin || ""));
    if (url.protocol !== "https:" || url.port || url.username || url.password || (url.pathname && url.pathname !== "/")) return null;
    return url.hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function createStorefrontOriginCheck({ resolve, now = () => Date.now(), env = process.env } = {}) {
  const cache = new Map();
  return async function isApprovedStorefrontOrigin(origin) {
    if (!storefrontCorsEnabled(env)) return false;
    const host = originHost(origin);
    if (!host) return false;
    const hit = cache.get(host);
    if (hit && hit.until > now()) return hit.ok;
    let ok = false;
    try {
      const site = await resolve({ host });
      ok = site?.state === "live";
    } catch {
      ok = false;
    }
    if (cache.size >= MAX_CACHE) cache.clear();
    cache.set(host, { ok, until: now() + CACHE_MS });
    return ok;
  };
}
