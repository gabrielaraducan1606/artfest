// src/features/creators/vendor/creatorsCatalogLogic.js
//
// Artfest Creators 1b - catalogul influencerilor pentru vânzători: logică pură
// (filtre <-> URL, parametrii API, texte de preț). Fără componente (testabil cu node --test).

import { formatFollowers, formatLei } from "../creatorsLogic.js";

export const CATALOG_API = "/api/vendor/creators";
export const CATALOG_PATH = "/vendor/influenceri";
export const catalogProfilePath = (slug) => `${CATALOG_PATH}/${encodeURIComponent(slug)}`;

// valorile din URL (în română, ușor de citit / distribuit) <-> valorile API
const COLLAB_URL = Object.freeze({ produse: "products", platita: "paid" });
const COLLAB_FROM_API = Object.freeze({ products: "produse", paid: "platita" });

export const PROMOTE_LINKS = Object.freeze({
  products: `${CATALOG_PATH}?colaborare=produse`,
  paid: `${CATALOG_PATH}?colaborare=platita`,
});

export const EMPTY_FILTERS = Object.freeze({ q: "", niche: "", category: "", platform: "", collab: "", budgetMax: "", sort: "relevance", page: 1 });

const SORTS = new Set(["relevance", "followers", "recent", "fee_asc"]);

/** URLSearchParams -> filtrele interfeței (valori necunoscute => goale). */
export function filtersFromSearch(search) {
  const params = new URLSearchParams(search || "");
  const budget = String(params.get("buget") || "").trim();
  const page = Number.parseInt(params.get("pagina") || "1", 10);
  const sort = params.get("sortare") || "relevance";
  return {
    q: String(params.get("q") || "").slice(0, 80),
    niche: params.get("nisa") || "",
    category: params.get("categorie") || "",
    platform: params.get("platforma") || "",
    collab: COLLAB_URL[params.get("colaborare")] || "",
    budgetMax: /^\d{1,6}$/.test(budget) && Number(budget) > 0 ? budget : "",
    sort: SORTS.has(sort) ? sort : "relevance",
    page: Number.isFinite(page) && page > 0 ? page : 1,
  };
}

/** Filtrele -> query string pentru URL-ul paginii (doar valorile setate). */
export function searchFromFilters(filters) {
  const f = { ...EMPTY_FILTERS, ...filters };
  const params = new URLSearchParams();
  if (f.q.trim()) params.set("q", f.q.trim());
  if (f.niche) params.set("nisa", f.niche);
  if (f.category) params.set("categorie", f.category);
  if (f.platform) params.set("platforma", f.platform);
  if (f.collab && COLLAB_FROM_API[f.collab]) params.set("colaborare", COLLAB_FROM_API[f.collab]);
  if (f.budgetMax) params.set("buget", String(f.budgetMax));
  if (f.sort && f.sort !== "relevance") params.set("sortare", f.sort);
  if (f.page > 1) params.set("pagina", String(f.page));
  const s = params.toString();
  return s ? `?${s}` : "";
}

/** Filtrele -> query string pentru API. */
export function apiQueryFromFilters(filters, pageSize = 12) {
  const f = { ...EMPTY_FILTERS, ...filters };
  const params = new URLSearchParams();
  if (f.q.trim()) params.set("q", f.q.trim());
  for (const key of ["niche", "category", "platform", "collab", "budgetMax"]) if (f[key]) params.set(key, String(f[key]));
  params.set("sort", f.sort || "relevance");
  params.set("page", String(f.page || 1));
  params.set("pageSize", String(pageSize));
  return `?${params.toString()}`;
}

/** Schimbarea unui filtru readuce lista la prima pagină. */
export function withFilter(filters, key, value) {
  return { ...filters, [key]: value, page: key === "page" ? value : 1 };
}

export function activeFilterCount(filters) {
  return ["q", "niche", "category", "platform", "collab", "budgetMax"].filter((k) => String(filters?.[k] || "").trim()).length;
}

/** Textul tarifului. În 1b: mereu orientativ, cerut de influencer, nu e ofertă finală. */
export function priceText(price) {
  if (!price?.creatorFeeCents) return null;
  return {
    amount: `${formatLei(price.creatorFeeCents)}`,
    label: "Tarif orientativ cerut de creator",
    note: "Orientativ, nu este o ofertă contractuală finală. Prețul final se stabilește la confirmarea colaborării.",
  };
}

export function followersText(n) {
  return Number(n) > 0 ? `${formatFollowers(n)} urmăritori (declarat)` : null;
}

export function resultsLabel(total) {
  const n = Number(total) || 0;
  if (n === 0) return "Niciun creator găsit";
  if (n === 1) return "1 creator";
  return `${new Intl.NumberFormat("ro-RO").format(n)} ${n % 100 >= 20 || n % 100 === 0 ? "de " : ""}creatori`;
}

/** Paginile afișate (cu „…”) pentru navigare. */
export function pageItems(page, pages) {
  const total = Math.max(Number(pages) || 1, 1);
  const current = Math.min(Math.max(Number(page) || 1, 1), total);
  const set = new Set([1, total, current - 1, current, current + 1].filter((p) => p >= 1 && p <= total));
  const sorted = [...set].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < sorted.length; i += 1) {
    if (i && sorted[i] - sorted[i - 1] > 1) out.push("…");
    out.push(sorted[i]);
  }
  return out;
}
