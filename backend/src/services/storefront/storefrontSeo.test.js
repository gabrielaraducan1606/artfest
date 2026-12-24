// SEO pe domeniul propriu + limita de magazine la servire. Fără rețea, fără bază de date (Prisma simulat).
import test from "node:test";
import assert from "node:assert/strict";
import { parseStorefrontPath, productJsonLd, storefrontPageSeo, storefrontRobots, storefrontSitemap } from "./storefrontSeo.js";
import { withinPlanStoreLimit } from "../domains/domainService.js";

const SERVICE = { id: "svc-a", vendorId: "v-a" };
const CATEGORIES = [
  { id: "c1", name: "Lumânări", slug: "lumanari", description: "Lumânări turnate manual", productCount: 2, children: [{ id: "c2", name: "Parfumate", slug: "parfumate", productCount: 0 }] },
];
const live = (over = {}) => ({
  state: "live",
  canonicalHost: "atelier-a-test.ro",
  publishedAt: new Date("2026-12-17T10:00:00Z"),
  service: SERVICE,
  categories: CATEGORIES,
  store: { name: "Atelier A", shortDescription: "Obiecte lucrate de mână", logoUrl: "https://cdn.example/logo.png" },
  config: { branding: { storeName: "" }, seo: { title: "", description: "" }, sections: [{ type: "hero", visible: true, settings: { imageUrl: "https://cdn.example/hero.jpg", subtitle: "" } }] },
  ...over,
});
const PRODUCT = {
  id: "p1",
  title: "Lumânare <cedru>",
  description: "Ceară de soia",
  images: ["https://cdn.example/p1.jpg", "/relativ.jpg"],
  availability: "READY",
  price: 45,
  priceCents: 4500,
  stockScope: "PRODUCT",
  readyQty: 5,
  isActive: true,
  isHidden: false,
  moderationStatus: "APPROVED",
  purchase: { canAddToCart: true, priceRange: { minCents: 4500, maxCents: 4500 } },
};

function fakeDb({ products = [PRODUCT], collection = null } = {}) {
  // alte modele (promoții, variante): goale
  const empty = { findMany: async () => [], findFirst: async () => null, findUnique: async () => null, count: async () => 0 };
  const known = {
    product: {
      findFirst: async ({ where }) => products.find((p) => p.id === where.id && where.serviceId === SERVICE.id) || null,
      findMany: async ({ where, take }) => {
        assert.equal(where.serviceId, SERVICE.id);
        assert.deepEqual([where.isActive, where.isHidden, where.moderationStatus], [true, false, "APPROVED"]);
        return products.slice(0, take).map((p) => ({ ...p, updatedAt: new Date("2026-12-20T00:00:00Z") }));
      },
      count: async () => products.length,
    },
    vendorCollection: { findFirst: async ({ where }) => (collection && where.id === collection.id ? collection : null) },
  };
  return new Proxy(known, { get: (t, k) => (k in t ? t[k] : typeof k === "string" && !k.startsWith("$") ? empty : undefined) });
}
const deps = (site = live()) => ({ publicStorefront: async () => site });
// prețurile pe canal: aici identitate (regula reală e testată în storefrontPricing.test.js)
const seo = (path, opts = {}) => storefrontPageSeo({ host: "atelier-a-test.ro", path, db: opts.db || fakeDb(opts), deps: deps(opts.site), now: new Date("2026-12-21T00:00:00Z") });

test("pagina principală: titlu/descriere din magazin, canonical pe domeniul propriu, Organization + WebSite", async () => {
  const s = await seo("/");
  assert.deepEqual([s.status, s.robots, s.title, s.description, s.canonical], [200, "index, follow", "Atelier A", "Obiecte lucrate de mână", "https://atelier-a-test.ro/"]);
  assert.equal(s.openGraph.image, "https://cdn.example/hero.jpg");
  assert.deepEqual(s.jsonLd.map((j) => j["@type"]), ["Organization", "WebSite"]);
  const custom = await seo("/", { site: live({ config: { ...live().config, seo: { title: "Lumânări artizanale Cluj", description: "Comandă online" } } }) });
  assert.deepEqual([custom.title, custom.description], ["Lumânări artizanale Cluj", "Comandă online"]);
});

test("produs: JSON-LD cu prețul canalului și disponibilitatea; imagini relative excluse; canonical fără parametri", async () => {
  const s = await seo("/produs/p1?utm_source=x");
  assert.equal(s.canonical, "https://atelier-a-test.ro/produs/p1");
  assert.equal(s.openGraph.type, "product");
  const ld = s.jsonLd[0];
  assert.deepEqual([ld["@type"], ld.offers.price, ld.offers.priceCurrency, ld.offers.availability], ["Product", "45.00", "RON", "https://schema.org/InStock"]);
  assert.deepEqual(ld.image, ["https://cdn.example/p1.jpg"]);
  assert.equal(ld.brand.name, "Atelier A");
  // epuizat / variante cu prețuri diferite
  const sold = productJsonLd({ ...PRODUCT, purchase: { canAddToCart: false, priceRange: { minCents: 4500, maxCents: 6000 } } }, { url: "u", storeName: "A" });
  assert.deepEqual([sold.offers["@type"], sold.offers.lowPrice, sold.offers.highPrice, sold.offers.availability], ["AggregateOffer", "45.00", "60.00", "https://schema.org/OutOfStock"]);
  assert.equal(productJsonLd({ ...PRODUCT, availability: "MADE_TO_ORDER" }, { url: "u", storeName: "A" }).offers.availability, "https://schema.org/MadeToOrder");
});

test("404 reale: produs străin / inexistent, categorie necunoscută, cale necunoscută; categorie cu descriere", async () => {
  for (const path of ["/produs/alt-magazin", "/categorie/nu-exista", "/pagina-inventata", "/colectie/x"]) {
    const s = await seo(path);
    assert.deepEqual([s.status, s.robots.startsWith("noindex"), s.canonical], [404, true, null], path);
  }
  const c = await seo("/categorie/lumanari?sort=noi");
  assert.deepEqual([c.status, c.title, c.description, c.canonical], [200, "Lumânări · Atelier A", "Lumânări turnate manual", "https://atelier-a-test.ro/categorie/lumanari"]);
  assert.equal((await seo("/produse?pagina=1&sort=pret-crescator")).canonical, "https://atelier-a-test.ro/produse");
});

test("coș / finalizare / comandă: neindexabile; domeniu necunoscut 404, suspendat 503, ambele noindex", async () => {
  for (const path of ["/cos", "/finalizare-comanda", "/comanda/abc"]) assert.match((await seo(path)).robots, /^noindex/, path);
  const unknown = await seo("/", { site: { state: "unknown" } });
  assert.deepEqual([unknown.status, unknown.robots, unknown.canonical], [404, "noindex, nofollow", null]);
  const suspended = await seo("/", { site: { state: "suspended", canonicalHost: "x.ro" } });
  assert.deepEqual([suspended.status, suspended.robots], [503, "noindex, nofollow"]);
  assert.equal(parseStorefrontPath("http://evil.example/"), null);
});

test("robots.txt și sitemap.xml: doar pentru magazinul public, fără date private", async () => {
  const r = await storefrontRobots({ host: "atelier-a-test.ro", deps: deps() });
  assert.match(r.body, /Sitemap: https:\/\/atelier-a-test\.ro\/sitemap\.xml/);
  assert.match(r.body, /Disallow: \/cos/);
  assert.equal((await storefrontRobots({ host: "x.ro", deps: deps({ state: "unknown" }) })).body, "User-agent: *\nDisallow: /\n");
  assert.equal((await storefrontRobots({ host: "x.ro", deps: deps({ state: "suspended" }) })).status, 503);

  const sm = await storefrontSitemap({ host: "atelier-a-test.ro", db: fakeDb(), deps: deps() });
  assert.equal(sm.status, 200);
  assert.match(sm.body, /<loc>https:\/\/atelier-a-test\.ro\/produs\/p1<\/loc><lastmod>2026-12-20<\/lastmod>/);
  assert.match(sm.body, /categorie\/lumanari/);
  assert.doesNotMatch(sm.body, /parfumate/, "categoria fără produse publice nu intră");
  assert.doesNotMatch(sm.body, /svc-a|v-a|cos|comanda/);
  assert.equal((await storefrontSitemap({ host: "x.ro", db: fakeDb(), deps: deps({ state: "unknown" }) })).status, 404);
});

test("limita planului la servire: după downgrade Business -> Pro rămâne public doar primul magazin aprobat", async () => {
  const rows = [
    { id: "d1", serviceId: "s1", provider: "vercel", publicationApprovedAt: new Date("2026-01-01") },
    { id: "d2", serviceId: "s2", provider: "vercel", publicationApprovedAt: new Date("2026-02-01") },
    { id: "d3", serviceId: "s3", provider: "vercel", publicationApprovedAt: new Date("2026-03-01") },
  ];
  const db = { vendorDomain: { findMany: async ({ where }) => (assert.equal(where.vendorId, "v1"), rows) } };
  const env = { NODE_ENV: "production" };
  const check = (serviceId, planCode) => withinPlanStoreLimit({ db, domain: { vendorId: "v1", serviceId }, planCode, env, now: new Date() });
  assert.deepEqual(await Promise.all(["s1", "s2", "s3"].map((s) => check(s, "pro"))), [true, false, false]);
  assert.deepEqual(await Promise.all(["s1", "s2", "s3"].map((s) => check(s, "business"))), [true, true, true]);
  // domeniile simulate nu ocupă locuri în producție
  const simDb = { vendorDomain: { findMany: async () => [{ ...rows[0], provider: "simulated" }, rows[1]] } };
  assert.equal(await withinPlanStoreLimit({ db: simDb, domain: { vendorId: "v1", serviceId: "s2" }, planCode: "pro", env, now: new Date() }), true);
});

test("downgrade: alegerea furnizorului primează (cea mai recentă); fără alegere rămâne primul aprobat", async () => {
  const rows = [
    { id: "d1", serviceId: "s1", provider: "vercel", publicationApprovedAt: new Date("2026-01-01") },
    { id: "d2", serviceId: "s2", provider: "vercel", publicationApprovedAt: new Date("2026-02-01") },
    { id: "d3", serviceId: "s3", provider: "vercel", publicationApprovedAt: new Date("2026-03-01") },
  ];
  const withChoice = (events) => ({
    vendorDomain: { findMany: async () => rows },
    vendorDomainEvent: {
      findMany: async ({ where }) => {
        assert.deepEqual([where.action, where.domain.vendorId], ["vendor_keep_active", "v1"]);
        return events.map((domainId) => ({ domainId }));
      },
    },
  });
  const env = { NODE_ENV: "production" };
  const served = async (events, planCode) =>
    Promise.all(["s1", "s2", "s3"].map((serviceId) => withinPlanStoreLimit({ db: withChoice(events), domain: { vendorId: "v1", serviceId }, planCode, env, now: new Date() })));
  assert.deepEqual(await served([], "pro"), [true, false, false]);
  assert.deepEqual(await served(["d3"], "pro"), [false, false, true]);
  assert.deepEqual(await served(["d2", "d3"], "pro"), [false, true, false], "cea mai recentă alegere (prima din listă)");
  assert.deepEqual(await served(["d3"], "business"), [true, true, true], "revenirea pe Business: toate active");
});

test("SEO pe produs pentru domeniul propriu: titlu / descriere proprii, cu revenire la datele produsului", async () => {
  const config = { ...live().config, seo: { title: "", description: "", products: [{ productId: "p1", title: "Lumânare cedru Cluj", description: "" }] } };
  const s = await seo("/produs/p1", { site: live({ config }) });
  assert.deepEqual([s.title, s.description], ["Lumânare cedru Cluj · Atelier A", "Ceară de soia"]);
  const plain = await seo("/produs/p1");
  assert.equal(plain.title, "Lumânare <cedru> · Atelier A");
});
