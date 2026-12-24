// src/features/storefront/storefrontHead.js
//
// Aplică în <head> metadatele SEO ale paginii curente a magazinului independent (titlu, descriere, robots,
// canonical, Open Graph, JSON-LD), primite de la GET /api/storefront/seo?host=&path= (backend:
// services/storefront/storefrontSeo.js - sursa unică, folosită și la injectarea în HTML de pe server).
// Elementele create aici poartă data-storefront-seo și se înlocuiesc la fiecare navigare.
// Doar pentru domeniul public; previzualizarea rămâne noindex (StorefrontPreviewPage).

const MARK = "data-storefront-seo";

function upsertMeta(doc, attr, key, content) {
  let el = doc.head.querySelector(`meta[${attr}="${key}"]`);
  if (content == null || content === "") {
    if (el?.hasAttribute(MARK)) el.remove();
    else if (el) el.setAttribute("content", "");
    return;
  }
  if (!el) {
    el = doc.createElement("meta");
    el.setAttribute(attr, key);
    el.setAttribute(MARK, "");
    doc.head.appendChild(el);
  }
  el.setAttribute("content", content);
}

/** Codul JSON-LD sigur în <script>: fără închiderea prematură a etichetei. */
export const jsonLdText = (data) => JSON.stringify(data).replace(/</g, "\\u003c");

export function applyStorefrontHead(seo, doc = globalThis.document) {
  if (!doc?.head || !seo) return;
  if (seo.title) doc.title = seo.title;
  upsertMeta(doc, "name", "description", seo.description || "");
  upsertMeta(doc, "name", "robots", seo.robots || "index, follow");

  let canonical = doc.head.querySelector('link[rel="canonical"]');
  if (seo.canonical) {
    if (!canonical) {
      canonical = doc.createElement("link");
      canonical.setAttribute("rel", "canonical");
      canonical.setAttribute(MARK, "");
      doc.head.appendChild(canonical);
    }
    canonical.setAttribute("href", seo.canonical);
  } else if (canonical) canonical.remove();

  const og = seo.openGraph || {};
  for (const [key, value] of Object.entries({
    "og:type": og.type,
    "og:title": og.title,
    "og:description": og.description,
    "og:url": og.url,
    "og:image": og.image,
    "og:site_name": og.siteName,
    "og:locale": og.locale,
  })) {
    upsertMeta(doc, "property", key, value || "");
  }
  upsertMeta(doc, "name", "twitter:card", og.image ? "summary_large_image" : og.title ? "summary" : "");

  // ale noastre + cele injectate pe server la prima încărcare (middleware.js, data-seo-ssr-jsonld)
  doc.head.querySelectorAll(`script[type="application/ld+json"][${MARK}], script[type="application/ld+json"][data-seo-ssr-jsonld]`).forEach((el) => el.remove());
  for (const data of seo.jsonLd || []) {
    const script = doc.createElement("script");
    script.type = "application/ld+json";
    script.setAttribute(MARK, "");
    script.textContent = jsonLdText(data);
    doc.head.appendChild(script);
  }
}
