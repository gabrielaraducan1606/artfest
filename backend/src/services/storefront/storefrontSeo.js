// backend/src/services/storefront/storefrontSeo.js
//
// SEO pentru magazinele independente (domeniu propriu). O singură sursă pentru:
//   - metadatele unei pagini (titlu, descriere, canonical, robots, Open Graph, JSON-LD, cod HTTP), folosite
//     de aplicația Storefront în browser și, după aprobare, de injectarea în HTML la marginea Vercel
//     (același mecanism ca frontend/api/seo-produs.js pentru marketplace);
//   - sitemap.xml și robots.txt per domeniu.
//
// Reguli:
//   - DOAR versiunea publicată a unui domeniu conectat + aprobat + neexpirat + cu abonament activ
//     (publicStorefront -> domainService.resolveStoreByHost). Orice alt host: nimic indexabil;
//   - canonical = domeniul propriu, mereu (fără www, fără parametri de sortare). Nu trimite niciodată spre
//     Artfest și nu atinge canonicalul paginilor din marketplace (strategia: docs/domenii-seo-magazine.md);
//   - coșul, finalizarea și confirmarea comenzii nu se indexează;
//   - sitemap-ul conține doar adrese publice: pagini, categorii vizibile, produse aprobate și active. Nicio
//     dată privată (fără id-uri interne de furnizor, fără ciorne, fără comenzi).
// Modul pur peste Prisma; fără rețea.

import { prisma as defaultPrisma } from "../../db.js";
import { publicStorefront } from "./storefrontSite.js";
import { findCategoryBySlug, getStorefrontProduct, listStorefrontProducts, storefrontProductWhere } from "./storefrontCatalog.js";

export const SITEMAP_MAX_PRODUCTS = 5000;
const NOINDEX_PREFIXES = ["/cos", "/finalizare-comanda", "/comanda/"];
const TITLE_MAX = 70;
const DESCRIPTION_MAX = 170;

const clean = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
function clip(value, max) {
  const text = clean(value);
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
const absoluteUrl = (url) => (typeof url === "string" && /^https:\/\//i.test(url) ? url : null);
const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Calea cerută -> { path, query } normalizat; null pentru căi invalide. */
export function parseStorefrontPath(raw) {
  const text = typeof raw === "string" && raw ? raw : "/";
  if (text.length > 500 || !text.startsWith("/")) return null;
  let url;
  try {
    url = new URL(text, "https://storefront.invalid");
  } catch {
    return null;
  }
  const path = url.pathname.replace(/\/+$/, "") || "/";
  return { path, query: Object.fromEntries(url.searchParams) };
}

function storeIdentity(ctx) {
  const name = clean(ctx.config?.branding?.storeName) || ctx.store?.name || "Magazin";
  const hero = (ctx.config?.sections || []).find((s) => s.type === "hero" && s.visible !== false);
  const image =
    absoluteUrl(ctx.config?.seo?.imageUrl) ||
    absoluteUrl(hero?.settings?.imageUrl ?? hero?.imageUrl) ||
    absoluteUrl(ctx.store?.coverUrl) ||
    absoluteUrl(ctx.config?.branding?.logoUrl) ||
    absoluteUrl(ctx.store?.logoUrl);
  const description =
    clean(ctx.config?.seo?.description) || clean(ctx.store?.shortDescription) || clean(hero?.settings?.subtitle ?? hero?.subtitle) || clean(ctx.store?.about);
  return { name, image, description, logo: absoluteUrl(ctx.config?.branding?.logoUrl) || absoluteUrl(ctx.store?.logoUrl) };
}

const AVAILABILITY = {
  READY: "https://schema.org/InStock",
  MADE_TO_ORDER: "https://schema.org/MadeToOrder",
  PREORDER: "https://schema.org/PreOrder",
  SOLD_OUT: "https://schema.org/OutOfStock",
};

/** JSON-LD Product cu prețul de pe ACEST canal (regula de preț a domeniului propriu) și disponibilitatea reală. */
export function productJsonLd(product, { url, storeName }) {
  const minCents = product.purchase?.priceRange?.minCents ?? (product.price == null ? null : Math.round(product.price * 100));
  const maxCents = product.purchase?.priceRange?.maxCents ?? minCents;
  const availability = product.purchase && product.purchase.canAddToCart === false
    ? AVAILABILITY.SOLD_OUT
    : AVAILABILITY[product.availability] || AVAILABILITY.READY;
  const images = (product.images || []).map(absoluteUrl).filter(Boolean).slice(0, 5);
  const ld = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: clean(product.title),
    url,
    ...(images.length ? { image: images } : {}),
    ...(clean(product.description) ? { description: clip(product.description, 500) } : {}),
    brand: { "@type": "Brand", name: storeName },
  };
  if (minCents != null && minCents > 0) {
    ld.offers =
      maxCents && maxCents !== minCents
        ? { "@type": "AggregateOffer", priceCurrency: "RON", lowPrice: (minCents / 100).toFixed(2), highPrice: (maxCents / 100).toFixed(2), availability, url }
        : { "@type": "Offer", priceCurrency: "RON", price: (minCents / 100).toFixed(2), availability, url };
  }
  return ld;
}

function head({ status = 200, robots = "index, follow", title, description = "", canonical = null, ogType = "website", image = null, siteName, jsonLd = [] }) {
  return {
    status,
    robots,
    title: clip(title, TITLE_MAX * 2), // titlul complet „Pagină · Magazin” poate depăși 70; motoarele îl taie singure
    description: clip(description, DESCRIPTION_MAX),
    canonical,
    openGraph: canonical
      ? { type: ogType, title: clip(title, TITLE_MAX * 2), description: clip(description, DESCRIPTION_MAX), url: canonical, image, siteName, locale: "ro_RO" }
      : null,
    jsonLd,
  };
}

const notIndexable = (status, title) => head({ status, robots: "noindex, nofollow", title });

/**
 * Metadatele unei pagini publice a magazinului de pe `host`.
 * @returns {{ status, robots, title, description, canonical, openGraph, jsonLd }}
 */
export async function storefrontPageSeo({ host, path: rawPath, db = defaultPrisma, env = process.env, now = new Date(), deps = {} }) {
  const site = await (deps.publicStorefront || publicStorefront)({ host, db, env, now });
  if (site.state === "suspended") return notIndexable(503, "Magazin temporar indisponibil");
  if (site.state !== "live") return notIndexable(404, "Magazin indisponibil");
  // adresa Artfest a unui magazin cu domeniu propriu live: 301 spre aceeași pagină de pe domeniu
  if (site.redirectTo) {
    const target = String(rawPath || "/").startsWith("/") ? String(rawPath || "/").slice(0, 500) : "/";
    return { status: 301, location: `https://${site.redirectTo}${target}`, robots: "noindex, follow" };
  }

  const parsed = parseStorefrontPath(rawPath);
  const { name, image, description: storeDescription, logo } = storeIdentity(site);
  const origin = `https://${site.canonicalHost}`;
  const at = (p) => `${origin}${p === "/" ? "/" : p}`;
  const titled = (page) => (page ? `${page} · ${name}` : name);
  const missing = () => head({ status: 404, robots: "noindex, follow", title: titled("Pagina nu există"), siteName: name });
  if (!parsed) return missing();
  const { path, query } = parsed;

  if (NOINDEX_PREFIXES.some((p) => path === p.replace(/\/$/, "") || path.startsWith(p))) {
    return head({ robots: "noindex, nofollow", title: titled(path.startsWith("/comanda/") ? "Comanda ta" : path === "/cos" ? "Coșul tău" : "Finalizează comanda"), siteName: name });
  }

  if (path === "/") {
    const homeTitle = clean(site.config?.seo?.title) || name;
    return head({
      title: homeTitle,
      description: storeDescription,
      canonical: at("/"),
      image,
      siteName: name,
      jsonLd: [
        {
          "@context": "https://schema.org",
          "@type": "Organization",
          name,
          url: at("/"),
          ...(logo ? { logo } : {}),
          ...(storeDescription ? { description: clip(storeDescription, 300) } : {}),
        },
        { "@context": "https://schema.org", "@type": "WebSite", name, url: at("/"), inLanguage: "ro-RO" },
      ],
    });
  }

  const pageQuery = (base) => {
    const page = Number.parseInt(query.pagina, 10);
    return page > 1 ? `${base}?pagina=${Math.min(page, 200)}` : base;
  };

  if (path === "/produse") {
    const list = await listStorefrontProducts({ service: site.service, categories: site.categories, query: { pagina: query.pagina }, db, now });
    if (list.notFound || (list.page > 1 && list.page > list.pages)) return missing();
    return head({ title: titled("Produse"), description: storeDescription, canonical: at(pageQuery("/produse")), image, siteName: name });
  }

  const category = path.match(/^\/categorie\/([^/]+)$/);
  if (category) {
    const found = findCategoryBySlug(site.categories || [], decodeURIComponent(category[1]));
    if (!found) return missing();
    return head({
      title: titled(found.category.name),
      description: clean(found.category.description) || `${found.category.name} - ${name}`,
      canonical: at(pageQuery(`/categorie/${encodeURIComponent(found.category.slug)}`)),
      image,
      siteName: name,
    });
  }

  const collection = path.match(/^\/colectie\/([^/]+)$/);
  if (collection) {
    const list = await listStorefrontProducts({ service: site.service, categories: site.categories, query: { colectie: decodeURIComponent(collection[1]) }, db, now });
    if (list.notFound) return missing();
    const c = list.filter.collection;
    return head({
      title: titled(c.title),
      description: clean(c.description) || storeDescription,
      canonical: at(`/colectie/${encodeURIComponent(c.id)}`),
      image: absoluteUrl(c.coverImage) || image,
      siteName: name,
    });
  }

  const product = path.match(/^\/produs\/([^/]+)$/);
  if (product) {
    const found = await getStorefrontProduct({ service: site.service, productId: decodeURIComponent(product[1]), categories: site.categories, db, now });
    if (!found) return missing();
    const url = at(`/produs/${encodeURIComponent(found.id)}`);
    // titlu / descriere proprii acestui domeniu (Store Builder), cu revenire la datele produsului
    const own = (site.config?.seo?.products || []).find((p) => p.productId === found.id) || {};
    return head({
      title: titled(clean(own.title) || found.title),
      description: clean(own.description) || clean(found.description) || `${found.title} - ${name}`,
      canonical: url,
      ogType: "product",
      image: absoluteUrl(found.images?.[0]) || image,
      siteName: name,
      jsonLd: [productJsonLd(found, { url, storeName: name })],
    });
  }

  if (path === "/despre" || path === "/contact") {
    return head({ title: titled(path === "/despre" ? "Despre noi" : "Contact"), description: storeDescription, canonical: at(path), image, siteName: name });
  }
  return missing();
}

/** robots.txt al domeniului: indexare permisă doar pentru un magazin public. */
export async function storefrontRobots({ host, db = defaultPrisma, env = process.env, now = new Date(), deps = {} }) {
  const site = await (deps.publicStorefront || publicStorefront)({ host, db, env, now });
  // suspendat: 503 => motoarele amână accesarea fără să șteargă imediat paginile (revine odată cu abonamentul)
  if (site.state === "suspended") return { status: 503, body: "User-agent: *\nDisallow: /\n" };
  if (site.state !== "live") return { status: 200, body: "User-agent: *\nDisallow: /\n" };
  const lines = ["User-agent: *", "Allow: /", ...NOINDEX_PREFIXES.map((p) => `Disallow: ${p}`), "", `Sitemap: https://${site.canonicalHost}/sitemap.xml`, ""];
  return { status: 200, body: lines.join("\n") };
}

/** sitemap.xml al domeniului: doar adrese publice ale versiunii publicate. */
export async function storefrontSitemap({ host, db = defaultPrisma, env = process.env, now = new Date(), deps = {} }) {
  const site = await (deps.publicStorefront || publicStorefront)({ host, db, env, now });
  if (site.state !== "live") return { status: site.state === "suspended" ? 503 : 404, body: "" };
  // sitemap-ul există doar pe adresa canonică (domeniul propriu, dacă e live): fără adrese duplicate
  if (site.redirectTo) return { status: 404, body: "" };
  const origin = `https://${site.canonicalHost}`;
  const lastmod = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
  const urls = [
    { loc: `${origin}/`, lastmod: lastmod(site.publishedAt) },
    { loc: `${origin}/produse` },
    { loc: `${origin}/despre` },
    { loc: `${origin}/contact` },
  ];
  for (const root of site.categories || []) {
    if (root.productCount !== 0) urls.push({ loc: `${origin}/categorie/${encodeURIComponent(root.slug)}` });
    for (const child of root.children || []) {
      if (child.productCount !== 0) urls.push({ loc: `${origin}/categorie/${encodeURIComponent(child.slug)}` });
    }
  }
  const products = await db.product.findMany({
    where: storefrontProductWhere(site.service.id),
    select: { id: true, updatedAt: true },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
    take: SITEMAP_MAX_PRODUCTS,
  });
  for (const p of products) urls.push({ loc: `${origin}/produs/${encodeURIComponent(p.id)}`, lastmod: lastmod(p.updatedAt) });

  const body = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map((u) => `  <url><loc>${xml(u.loc)}</loc>${u.lastmod ? `<lastmod>${u.lastmod}</lastmod>` : ""}</url>`),
    "</urlset>",
    "",
  ].join("\n");
  return { status: 200, body };
}
