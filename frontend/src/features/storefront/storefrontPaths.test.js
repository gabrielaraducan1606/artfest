// node --test src/features/storefront/storefrontPaths.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  categoriesById,
  linkForTarget,
  listingQuery,
  previewBasePath,
  storefrontHostFromLocation,
  storefrontPaths,
} from "./storefrontPaths.js";

const tree = [
  { id: "c1", name: "Bijuterii", slug: "bijuterii", children: [{ id: "c2", name: "Cercei", slug: "cercei" }] },
  { id: "c3", name: "Căni", slug: "cani", children: [] },
];

test("adrese stabile: aceleași pe domeniu și în previzualizare (doar rădăcina diferă)", () => {
  const pub = storefrontPaths("");
  const prev = storefrontPaths(previewBasePath("s1"));
  assert.equal(pub.home, "/");
  assert.equal(prev.home, "/vendor/store-builder/site/s1");
  assert.equal(pub.products(), "/produse");
  assert.equal(pub.products({ sort: "noi", pagina: 1 }), "/produse?sort=noi", "pagina 1 nu apare în adresă");
  assert.equal(pub.products({ sort: "pret-crescator", pagina: 2 }), "/produse?sort=pret-crescator&pagina=2");
  assert.equal(pub.category("cercei"), "/categorie/cercei");
  assert.equal(prev.category("cercei", { pagina: 3 }), "/vendor/store-builder/site/s1/categorie/cercei?pagina=3");
  assert.equal(pub.product("p 1"), "/produs/p%201");
  assert.equal(pub.collection("k1"), "/colectie/k1");
  assert.equal(pub.about, "/despre");
  assert.equal(prev.contact, "/vendor/store-builder/site/s1/contact");
  assert.equal(previewBasePath("a/b"), "/vendor/store-builder/site/a%2Fb");
});

test("meniul: categoria magazinului după id -> slug; destinații necunoscute / ascunse fără adresă", () => {
  const paths = storefrontPaths("");
  const categories = categoriesById(tree);
  const link = (target) => linkForTarget(target, { paths, categories });
  assert.equal(link({ type: "home" }), "/");
  assert.equal(link({ type: "products" }), "/produse");
  assert.equal(link({ type: "about" }), "/despre");
  assert.equal(link({ type: "contact" }), "/contact");
  assert.equal(link({ type: "storeCategory", ref: "c1" }), "/categorie/bijuterii");
  assert.equal(link({ type: "storeCategory", ref: "c2" }), "/categorie/cercei", "subcategoria are adresa ei");
  assert.equal(link({ type: "storeCategory", ref: "ascunsa" }), null, "categorie ascunsă / ștearsă / străină: fără link");
  assert.equal(link({ type: "collection", ref: "k1" }), "/colectie/k1");
  assert.equal(link({ type: "category", ref: "decor" }), null, "taxonomia generală Artfest nu există pe magazinul independent");
  assert.equal(link({ type: "product", ref: "p1" }), "/produs/p1");
  assert.equal(link({ type: "page", ref: "x" }), null, "paginile proprii nu sunt încă configurabile");
  assert.equal(link(null), null);
  assert.equal(categories.get("c2").parent.id, "c1");
});

test("parametrii de listă: doar cei cunoscuți", () => {
  const params = new URLSearchParams("tip=decor&sort=noi&pagina=2&host=altul.ro&categorie=x");
  assert.deepEqual(listingQuery(params), { sort: "noi", pagina: "2" }, "fără ?tip= (categoriile Artfest)");
});

test("aplicația publică pornește DOAR local pe *.localhost; niciodată într-un build de producție", () => {
  assert.equal(storefrontHostFromLocation({ hostname: "atelier-a-test.ro.localhost" }, { dev: true }), "atelier-a-test.ro");
  assert.equal(storefrontHostFromLocation({ hostname: "www.Atelier.ro.localhost" }, { dev: true }), "www.atelier.ro");
  assert.equal(storefrontHostFromLocation({ hostname: "localhost" }, { dev: true }), null, "marketplace-ul local");
  assert.equal(storefrontHostFromLocation({ hostname: "test.localhost" }, { dev: true }), null, "fără domeniu (fără punct)");
  assert.equal(storefrontHostFromLocation({ hostname: "artfest.ro" }, { dev: true }), null);
  for (const hostname of ["atelier-a-test.ro.localhost", "artfest.ro", "www.artfest.ro", "magazin.ro"]) {
    assert.equal(storefrontHostFromLocation({ hostname }, { dev: false }), null, `producție: ${hostname}`);
  }
});

test("producție: magazinul pornește doar cu găzduirea activată și niciodată pe adresele Artfest", () => {
  const loc = (hostname) => ({ hostname });
  assert.equal(storefrontHostFromLocation(loc("atelier-a.ro"), { hosting: false }), null, "implicit oprit");
  assert.equal(storefrontHostFromLocation(loc("atelier-a.ro"), { hosting: true }), "atelier-a.ro");
  assert.equal(storefrontHostFromLocation(loc("www.atelier-a.ro"), { hosting: true }), "www.atelier-a.ro");
  for (const h of ["artfest.ro", "www.artfest.ro", "artfest-git-main.vercel.app", "localhost", "10.0.0.1"]) {
    assert.equal(storefrontHostFromLocation(loc(h), { hosting: true }), null, h);
  }
  assert.equal(storefrontHostFromLocation(loc("beta.artfest.ro"), { hosting: true, platformHosts: ["beta.artfest.ro"] }), null);
});

test("previzualizarea de test: doar pe *.vercel.app, cu domeniul indicat", () => {
  assert.equal(storefrontHostFromLocation({ hostname: "artfest-git-x.vercel.app" }, { previewStoreHost: "atelier-a-test.ro" }), "atelier-a-test.ro");
  assert.equal(storefrontHostFromLocation({ hostname: "www.artfest.ro" }, { previewStoreHost: "atelier-a-test.ro" }), null);
});
