// node --test src/features/creators/vendor/creatorsCatalogLogic.test.js
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  PROMOTE_LINKS,
  activeFilterCount,
  apiQueryFromFilters,
  catalogProfilePath,
  filtersFromSearch,
  pageItems,
  priceText,
  resultsLabel,
  searchFromFilters,
  withFilter,
} from "./creatorsCatalogLogic.js";

test("linkurile din „Promovează-ți magazinul” aplică filtrul de colaborare", () => {
  assert.equal(filtersFromSearch(PROMOTE_LINKS.products.split("?")[1]).collab, "products");
  assert.equal(filtersFromSearch(PROMOTE_LINKS.paid.split("?")[1]).collab, "paid");
});

test("URL <-> filtre: dus-întors, valori invalide ignorate", () => {
  const f = { q: "ana", niche: "home_decor", category: "group:home", platform: "TIKTOK", collab: "paid", budgetMax: "500", sort: "followers", page: 2 };
  assert.deepEqual(filtersFromSearch(searchFromFilters(f)), f);
  const bad = filtersFromSearch("?colaborare=gratis&buget=-3&sortare=x&pagina=abc");
  assert.deepEqual([bad.collab, bad.budgetMax, bad.sort, bad.page], ["", "", "relevance", 1]);
  assert.equal(searchFromFilters({}), "");
});

test("parametrii API includ doar filtrele setate + sortare și paginare", () => {
  const q = new URLSearchParams(apiQueryFromFilters({ category: "group:home", collab: "products", page: 3 }, 12));
  assert.deepEqual(Object.fromEntries(q), { category: "group:home", collab: "products", sort: "relevance", page: "3", pageSize: "12" });
});

test("schimbarea unui filtru revine la pagina 1; contorul de filtre active", () => {
  const f = withFilter({ page: 4, niche: "" }, "niche", "art");
  assert.deepEqual([f.page, f.niche], [1, "art"]);
  assert.equal(withFilter({ page: 1 }, "page", 3).page, 3);
  assert.equal(activeFilterCount({ q: " ", niche: "art", collab: "paid", sort: "recent" }), 2);
});

test("prețul e afișat ca orientativ, nu ca ofertă finală", () => {
  assert.equal(priceText({ creatorFeeCents: null }), null);
  const t = priceText({ creatorFeeCents: 45000, indicative: true, final: false });
  assert.match(t.amount, /450 lei/);
  assert.match(t.label, /orientativ/i);
  assert.match(t.note, /nu este o ofertă contractuală finală/);
});

test("texte: rezultate, paginare, link profil", () => {
  assert.equal(resultsLabel(0), "Niciun creator găsit");
  assert.equal(resultsLabel(1), "1 creator");
  assert.equal(resultsLabel(5), "5 creatori");
  assert.equal(resultsLabel(25), "25 de creatori");
  assert.deepEqual(pageItems(1, 1), [1]);
  assert.deepEqual(pageItems(5, 10), [1, "…", 4, 5, 6, "…", 10]);
  assert.deepEqual(pageItems(1, 3), [1, 2, 3]);
  assert.equal(catalogProfilePath("ana pop"), "/vendor/influenceri/ana%20pop");
});
