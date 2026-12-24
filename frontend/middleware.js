// frontend/middleware.js - Vercel Routing Middleware (proiecte fără framework: fișier la rădăcina proiectului,
// lângă package.json; "type": "module"; runtime implicit Node.js). Documentație:
// https://vercel.com/docs/routing-middleware și https://vercel.com/docs/routing-middleware/js-reference
//
// ACTIVĂ DOAR pe domeniile magazinelor independente. Pe artfest.ro / www.artfest.ro / *.vercel.app întoarce
// imediat „continuă” (nicio cerere spre backend, niciun răspuns modificat). În plus, matcherul de mai jos
// limitează invocarea la căile magazinului: rutele marketplace (/magazin, /admin, /vendor, /api, fișierele
// statice etc.) nu ajung deloc aici.
//
// Pe un domeniu de magazin: robots.txt și sitemap.xml ale magazinului (backend), iar paginile primesc
// metadatele SEO direct în HTML, cu 404 / 503 reale (api/_lib/storefrontPage.js).
//
// Activarea în producție cere aprobare: domeniul trebuie adăugat în proiectul Vercel (adaptorul din backend,
// oprit) și build-ul cu VITE_STOREFRONT_HOSTING_ENABLED=1. Fără domenii de magazin atașate, middleware-ul nu are
// ce servi: toate hosturile proiectului sunt ale Artfest.

import { createStorefrontHandler } from "./api/_lib/storefrontPage.js";

export const config = {
  runtime: "nodejs",
  // DOAR căile magazinului independent (frontend/src/features/storefront/storefrontPaths.js)
  matcher: [
    "/",
    "/robots.txt",
    "/sitemap.xml",
    "/produse",
    "/produs/:path*",
    "/categorie/:path*",
    "/colectie/:path*",
    "/despre",
    "/contact",
    "/cos",
    "/finalizare-comanda",
    "/comanda/:path*",
  ],
};

const handle = createStorefrontHandler({ backendOrigin: process.env.BACKEND_ORIGIN || "https://artfest.onrender.com" });
const platformHosts = String(process.env.PLATFORM_HOSTS || "")
  .split(",")
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);

// „continuă neatins”: identic cu next() din @vercel/functions 4.0.6 (middleware.js: headers.set("x-middleware-next", "1"))
const continueRequest = () => new Response(null, { headers: { "x-middleware-next": "1" } });

export default async function middleware(request) {
  if (process.env.STOREFRONT_MIDDLEWARE_ENABLED !== "1") return continueRequest();
  try {
    return (await handle(request, { platformHosts, env: process.env })) || continueRequest();
  } catch (error) {
    console.error("[storefront-middleware]", error?.message);
    return continueRequest(); // nicio eroare a magazinelor nu blochează site-ul
  }
}
