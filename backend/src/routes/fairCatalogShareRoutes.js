// backend/src/routes/fairCatalogShareRoutes.js
//
// Previzualizarea linkurilor artfest.ro/cadou pe Facebook / WhatsApp / Messenger etc.: crawlerele
// nu rulează JavaScript, deci Vercel le trimite (doar după user-agent) aici, la HTML cu Open Graph.
// Vizitatorii obișnuiți primesc aplicația normală. Fără date personale / interne.
//   GET /og/cadou          - catalogul
//   GET /og/cadou/p/:id    - un produs (titlu, preț, fotografie)

import { Router } from "express";
import { getPublicCatalog, publicItemDetail } from "../services/fairCatalogService.js";
import { CATALOG_PUBLIC_PATH, DEFAULT_CATALOG_TEXTS } from "../config/artfestFairCatalog.js";
import { formatLei } from "../lib/fairCatalogFormat.js";

const esc = (s = "") => String(s).replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[m]);

export const SHARE_TEXT = "Descoperă cadourile de la Târgul de Crăciun din Buzău. Alege, rezervă și ridică de la căsuța Artfest!";

function page({ title, description, url, image }) {
  return `<!doctype html>
<html lang="ro"><head>
<meta charset="utf-8">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${esc(url)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Artfest">
<meta property="og:locale" content="ro_RO">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(url)}">
<meta property="og:image" content="${esc(image)}">
<meta property="og:image:alt" content="${esc(title)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(description)}">
<meta name="twitter:image" content="${esc(image)}">
</head><body><a href="${esc(url)}">${esc(title)}</a></body></html>`;
}

export function createFairCatalogShareRouter({ env = process.env } = {}) {
  const router = Router();
  const appUrl = () => String(env.APP_URL || "https://www.artfest.ro").replace(/\/+$/, "");
  const defaultImage = () => `${appUrl()}/cover.png`;

  router.get("/cadou", async (_req, res) => {
    let image = defaultImage();
    try {
      const snap = await getPublicCatalog();
      if (snap.catalog?.enabled && snap.catalog.texts?.bannerImageUrl) image = snap.catalog.texts.bannerImageUrl;
    } catch {
      /* previzualizarea implicită */
    }
    res.set("Cache-Control", "public, max-age=300, s-maxage=600");
    res.type("html").send(
      page({
        title: `${DEFAULT_CATALOG_TEXTS.heroTitle} | Târgul de Crăciun Artfest Buzău`,
        description: SHARE_TEXT,
        url: `${appUrl()}${CATALOG_PUBLIC_PATH}`,
        image,
      })
    );
  });

  router.get("/cadou/p/:id", async (req, res) => {
    const url = `${appUrl()}${CATALOG_PUBLIC_PATH}/p/${encodeURIComponent(String(req.params.id || ""))}`;
    let item = null;
    try {
      const snap = await getPublicCatalog();
      if (snap.catalog?.enabled) item = publicItemDetail(snap, String(req.params.id || ""));
    } catch {
      item = null;
    }
    res.set("Cache-Control", "public, max-age=300, s-maxage=600");
    if (!item) {
      return res.type("html").send(page({ title: "Cadouri de la Târgul de Crăciun Artfest Buzău", description: SHARE_TEXT, url, image: defaultImage() }));
    }
    return res.type("html").send(
      page({
        title: `${item.title} – ${formatLei(item.priceCents)}`,
        description: `${item.description ? `${item.description.slice(0, 140)}… ` : ""}Rezervă online și ridică de la căsuța Artfest, Piața Daciei, Buzău.`,
        url,
        image: item.image || defaultImage(),
      })
    );
  });

  return router;
}

export default createFairCatalogShareRouter();
