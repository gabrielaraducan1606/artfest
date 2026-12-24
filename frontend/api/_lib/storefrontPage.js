// frontend/api/_lib/storefrontPage.js
//
// Logica middleware-ului pentru domeniile magazinelor independente (frontend/middleware.js), pură și testabilă
// fără rețea (fetch injectat). Fișierele cu prefix "_" din /api nu devin endpoint-uri Vercel.
//
// Reguli de izolare:
//  - adresele Artfest (artfest.ro, www.artfest.ro, *.vercel.app, localhost, IP-uri, VITE_PLATFORM_HOSTS)
//    NU sunt atinse niciodată: middleware-ul lasă cererea să continue exact ca înainte;
//  - hostul e validat strict (doar litere mici, cifre, cratimă, puncte) înainte de orice cerere spre backend;
//  - backendul decide ce magazin (dacă vreunul) e public pe host: doar domenii conectate + aprobate +
//    neexpirate, doar versiunea publicată (storefrontSeo.js). Un host necunoscut primește 404 + noindex;
//  - cache-ul din memorie are cheia host + cale (niciodată doar calea), deci un magazin nu poate primi
//    metadatele altuia; răspunsurile HTML nu sunt stocate în CDN (private, no-store pe erori).

import { injectHead } from "./htmlHead.js";

export const DEFAULT_PLATFORM_HOSTS = Object.freeze(["artfest.ro", "www.artfest.ro"]);
const HOST_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function normalizeHost(raw) {
  return String(raw || "")
    .split(",")[0]
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, "")
    .replace(/\.$/, "");
}

export function isPlatformHost(host, extra = []) {
  return (
    !host ||
    DEFAULT_PLATFORM_HOSTS.includes(host) ||
    extra.includes(host) ||
    host.endsWith(".vercel.app") ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    /^[\d.]+$/.test(host) ||
    host.includes(":") ||
    host.includes("[")
  );
}

export const isValidStoreHost = (host) => HOST_RE.test(host);

/** Ținta unei redirecționări venite din backend: doar https, host valid de magazin, cale relativă. */
export function safeRedirect(location) {
  try {
    const u = new URL(String(location || ""));
    if (u.protocol !== "https:" || u.username || u.password || u.port || !isValidStoreHost(u.hostname) || isPlatformHost(u.hostname)) return null;
    return `https://${u.hostname}${u.pathname}${u.search}`;
  } catch {
    return null;
  }
}

/**
 * DOAR previzualizarea Vercel de test: adresa *.vercel.app a deployment-ului Preview se comportă ca domeniul
 * de test indicat (ex. domeniul SIMULAT atelier-a-test.ro de pe backendul DEV). Niciodată în producție:
 * cere VERCEL_ENV=preview (variabilă de sistem Vercel) și o adresă *.vercel.app; altfel null.
 */
export function previewStoreHost(requestHost, env = {}) {
  if (env.VERCEL_ENV !== "preview") return null;
  const target = normalizeHost(env.STOREFRONT_PREVIEW_STORE_HOST);
  if (!target || !isValidStoreHost(target) || isPlatformHost(target)) return null;
  return String(requestHost || "").endsWith(".vercel.app") ? target : null;
}

/** Ce face middleware-ul pentru o cerere: pass (neatins) / robots / sitemap / page / bad_host. */
export function classifyRequest({ host, pathname, method = "GET", platformHosts = [] }) {
  if (isPlatformHost(host, platformHosts)) return { kind: "pass" };
  if (!isValidStoreHost(host)) return { kind: "bad_host" };
  if (method !== "GET" && method !== "HEAD") return { kind: "pass" };
  if (pathname === "/robots.txt") return { kind: "robots" };
  if (pathname === "/sitemap.xml") return { kind: "sitemap" };
  return { kind: "page" };
}

function createTtlCache({ max = 500, ttlMs = 60_000, now = () => Date.now() } = {}) {
  const map = new Map();
  return {
    get(key) {
      const hit = map.get(key);
      if (!hit) return undefined;
      if (hit.expires <= now()) {
        map.delete(key);
        return undefined;
      }
      return hit.value;
    },
    set(key, value) {
      if (map.size >= max) map.delete(map.keys().next().value);
      map.set(key, { value, expires: now() + ttlMs });
    },
    size: () => map.size,
  };
}

export function headFromSeo(seo) {
  return {
    title: seo.title,
    description: seo.description,
    canonical: seo.canonical,
    ogTitle: seo.openGraph?.title,
    ogDescription: seo.openGraph?.description,
    ogUrl: seo.openGraph?.url,
    ogImage: seo.openGraph?.image,
    jsonLd: seo.jsonLd?.length ? (seo.jsonLd.length === 1 ? seo.jsonLd[0] : seo.jsonLd) : null,
    robots: seo.robots,
  };
}

const html = (body, status, headers = {}) =>
  new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8", ...headers } });
const text = (body, status, type, headers = {}) => new Response(body, { status, headers: { "Content-Type": type, ...headers } });

/**
 * @param {{ backendOrigin: string, fetchImpl?: typeof fetch, timeoutMs?: number, now?: () => number }} options
 * @returns {(request: Request, ctx?: { platformHosts?: string[], shellUrl?: string }) => Promise<Response|null>}
 *          null = cererea nu e a unui magazin (middleware-ul o lasă să continue neatinsă)
 */
export function createStorefrontHandler({ backendOrigin, fetchImpl = globalThis.fetch, timeoutMs = 4000, now = () => Date.now() } = {}) {
  const seoCache = createTtlCache({ max: 1000, ttlMs: 60_000, now });
  const shellCache = createTtlCache({ max: 4, ttlMs: 300_000, now });
  const backend = String(backendOrigin || "").replace(/\/+$/, "");
  const timed = (url, init = {}) => fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });

  async function shellFor(shellUrl) {
    const cached = shellCache.get(shellUrl);
    if (cached) return cached;
    const r = await timed(shellUrl);
    if (!r.ok) throw new Error(`shell_${r.status}`);
    const body = await r.text();
    shellCache.set(shellUrl, body);
    return body;
  }

  return async function handle(request, { platformHosts = [], shellUrl, env = {} } = {}) {
    const url = new URL(request.url);
    const requestHost = normalizeHost(request.headers.get("host") || url.host);
    const host = previewStoreHost(requestHost, env) || requestHost;
    const route = classifyRequest({ host, pathname: url.pathname, method: request.method, platformHosts });
    if (route.kind === "pass") return null;
    if (route.kind === "bad_host") return text("Not found", 404, "text/plain; charset=utf-8", { "X-Robots-Tag": "noindex" });

    if (route.kind === "robots" || route.kind === "sitemap") {
      const file = route.kind === "robots" ? "robots.txt" : "sitemap.xml";
      try {
        const r = await timed(`${backend}/api/storefront/${file}?host=${encodeURIComponent(host)}`);
        const body = await r.text();
        const type = route.kind === "robots" ? "text/plain; charset=utf-8" : r.ok ? "application/xml; charset=utf-8" : "text/plain; charset=utf-8";
        return text(body, r.status, type, { "Cache-Control": r.ok ? "public, max-age=600" : "no-store", ...(route.kind === "sitemap" ? { "X-Robots-Tag": "noindex" } : {}) });
      } catch {
        // backend indisponibil: 503 temporar (motoarele nu scot paginile din index)
        return text("", 503, "text/plain; charset=utf-8", { "Retry-After": "600", "Cache-Control": "no-store" });
      }
    }

    // pagină: shell-ul SPA + metadatele paginii, cu codul HTTP corect
    let shell;
    try {
      shell = await shellFor(shellUrl || new URL("/index.html", url).toString());
    } catch {
      return html("<!doctype html><title>Magazin temporar indisponibil</title>", 503, { "Retry-After": "600", "Cache-Control": "no-store" });
    }
    const path = `${url.pathname}${url.search}`.slice(0, 500);
    const key = `${host}\n${path}`; // cheia include MEREU hostul: fără scurgeri între magazine
    let seo = seoCache.get(key);
    if (seo === undefined) {
      try {
        const r = await timed(`${backend}/api/storefront/seo?host=${encodeURIComponent(host)}&path=${encodeURIComponent(path)}`);
        seo = r.ok ? (await r.json())?.seo || null : null;
      } catch {
        seo = null;
      }
      if (seo) seoCache.set(key, seo);
    }
    if (!seo) {
      // fără metadate (backend indisponibil): pagina se încarcă oricum, React cere singur datele
      return html(shell, 200, { "Cache-Control": "no-store" });
    }
    // adresa Artfest a unui magazin cu domeniu propriu live: 301 spre domeniu (doar https + host valid)
    if (seo.status === 301) {
      const target = safeRedirect(seo.location);
      if (target) return new Response(null, { status: 301, headers: { Location: target, "Cache-Control": "public, max-age=300" } });
    }
    const headers = { "Cache-Control": seo.status === 200 ? "private, max-age=0, must-revalidate" : "no-store" };
    if (seo.robots?.startsWith("noindex")) headers["X-Robots-Tag"] = seo.robots;
    if (seo.status === 503) headers["Retry-After"] = "3600";
    return html(request.method === "HEAD" ? null : injectHead(shell, headFromSeo(seo)), seo.status || 200, headers);
  };
}
