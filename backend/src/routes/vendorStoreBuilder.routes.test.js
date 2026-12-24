// src/routes/vendorStoreBuilder.routes.test.js
//
// Store Builder pe rutele REALE (auth, proprietate, drepturi pe plan, ciornă vs publicat).
// Prisma in-memory, fără rețea. Concurența reală pe PostgreSQL nu se poate verifica aici.
// Rulare: node --experimental-test-module-mocks --test src/routes/vendorStoreBuilder.routes.test.js

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:5";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
process.env.R2_PUBLIC_BASE_URL = "https://cdn.test";

import { test, mock, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";

const DAY = 86400000;
let data;
let tables; // "ready" | "missing" | "no_client"
let seq = 0;

const missing = () => {
  if (tables === "missing") throw Object.assign(new Error("table does not exist"), { code: "P2021" });
};
const siteWithVersion = (site) =>
  site && { ...structuredClone(site), publishedVersion: data.versions.find((v) => v.id === site.publishedVersionId) || null };
const findSite = (where) => data.sites.find((s) => (where.id ? s.id === where.id : s.serviceId === where.serviceId));
const serviceRow = (s) => ({ ...s, vendor: data.vendors.find((v) => v.id === s.vendorId) });

const independentStore = {
  async findUnique({ where, select }) {
    missing();
    const site = siteWithVersion(findSite(where));
    if (site && select?.service) site.service = serviceRow(data.services.find((s) => s.id === site.serviceId));
    return site || null;
  },
  async findFirst() {
    missing();
    return data.sites[0] || null;
  },
  async create({ data: input }) {
    missing();
    const site = {
      id: `site${++seq}`, draftRevision: 1, draftUpdatedAt: new Date(), status: "UNPUBLISHED", publishedVersionId: null, ...input,
    };
    data.sites.push(site);
    return siteWithVersion(site);
  },
  async updateMany({ where, data: patch }) {
    missing();
    const rows = data.sites.filter((s) => Object.entries(where).every(([k, v]) => s[k] === v));
    for (const row of rows) {
      const { draftRevision, ...rest } = patch;
      Object.assign(row, structuredClone(rest));
      if (draftRevision) row.draftRevision += draftRevision.increment;
    }
    return { count: rows.length };
  },
  async update({ where, data: patch }) {
    const site = Object.assign(findSite(where), patch);
    return siteWithVersion(site);
  },
  async deleteMany({ where }) {
    missing();
    const ids = data.services.filter((s) => s.vendorId === where.service.is.vendorId).map((s) => s.id);
    const before = data.sites.length;
    data.sites = data.sites.filter((s) => !ids.includes(s.serviceId));
    return { count: before - data.sites.length };
  },
};

const prisma = {
  get independentStore() {
    return tables === "no_client" ? undefined : independentStore;
  },
  independentStoreVersion: {
    async aggregate({ where }) {
      const numbers = data.versions.filter((v) => v.storeId === where.storeId).map((v) => v.number);
      return { _max: { number: numbers.length ? Math.max(...numbers) : null } };
    },
    async create({ data: input }) {
      const version = structuredClone({ id: `ver${++seq}`, ...input });
      data.versions.push(version);
      return version;
    },
  },
  user: { findUnique: async ({ where }) => data.users.find((u) => u.id === where.id) || null },
  vendor: {
    async findUnique({ where }) {
      const v = data.vendors.find((x) => (where.id ? x.id === where.id : x.userId === where.userId));
      return v ? { ...v, user: data.users.find((u) => u.id === v.userId) } : null;
    },
  },
  vendorService: {
    findUnique: async ({ where }) => data.services.find((x) => x.id === where.id) || null,
    async findFirst({ where }) {
      const s = data.services.find((x) => x.id === where.id && x.vendorId === where.vendorId && x.typeCode === where.type.is.code);
      return s ? serviceRow(s) : null;
    },
    async findMany({ where, select }) {
      if (select.independentStore) missing();
      return data.services
        .filter((s) => s.vendorId === where.vendorId && s.typeCode === where.type.is.code)
        .map((s) => ({ ...serviceRow(s), independentStore: siteWithVersion(findSite({ serviceId: s.id })) || null }));
    },
  },
  product: {
    findMany: async ({ where, take, skip = 0 }) => publicProducts(where).slice(skip, take == null ? undefined : skip + take).map(productRow),
    findFirst: async ({ where }) => {
      const p = publicProducts(where)[0];
      return p ? { ...productRow(p), description: "Descriere", storeCategories: (p.cats || []).map((categoryId) => ({ categoryId })) } : null;
    },
    // referințele din Store Builder (where.id.in) sau totalul unei liste din Storefront
    count: async ({ where }) =>
      where.id?.in
        ? data.products.filter((p) => where.id.in.includes(p.id) && p.serviceId === where.serviceId).length
        : publicProducts(where).length,
    groupBy: async ({ where }) => {
      const n = data.products.filter((p) => p.serviceId === where.serviceId).length;
      return n ? [{ category: "cadouri", _count: { _all: n } }] : [];
    },
  },
  vendorCollection: {
    findFirst: async ({ where }) =>
      data.collections.find((c) => c.id === where.id && c.vendorId === where.vendorId && c.isActive !== false) || null,
    count: async ({ where }) => data.collections.filter((c) => where.id.in.includes(c.id) && c.vendorId === where.vendorId).length,
    findMany: async ({ where }) =>
      data.collections.filter((c) => c.vendorId === where.vendorId).map((c) => ({ ...c, _count: { items: c.ownItems } })),
  },
  vendorSubscription: { findMany: async ({ where }) => data.subscriptions.filter((s) => where.vendorId.in.includes(s.vendorId)) },
  subscriptionPlan: { findUnique: async () => ({ id: "basic", code: "basic", name: "Basic", commissionBps: 1200 }) },
  // legăturile produs - categorie individuală, doar pentru produsele publice cerute (numărul din „Categorii”)
  productStoreCategory: {
    findMany: async ({ where }) =>
      publicProducts(where.product.is).flatMap((p) =>
        (p.cats || []).filter((c) => where.categoryId.in.includes(c)).map((categoryId) => ({ productId: p.id, categoryId }))
      ),
  },
  // domeniile: magazinul s1 e public pe atelier-test.ro (aprobat + conectat), ca în HOSTS
  vendorDomain: {
    findMany: async ({ where }) =>
      Object.entries(HOSTS)
        .filter(([, serviceId]) => serviceId === where.serviceId)
        .map(([hostname]) => ({ hostname, provider: hostname === "atelier-test.ro" ? "simulated" : "vercel" })),
  },
  storeCategory: {
    findMany: async ({ where }) => data.storeCategories.filter((c) => c.serviceId === where.serviceId),
    count: async ({ where }) => data.storeCategories.filter((c) => where.id.in.includes(c.id) && c.serviceId === where.serviceId).length,
  },
  // candidații de promoții existenți (colecții Artfest / Produsul zilei): nu se aplică pe domeniul propriu
  collection: { findMany: async () => data.artfestCollections || [] },
  homepageFeature: { findMany: async () => data.features || [] },
  $transaction: (run) => run(prisma),
};

// aceleași condiții ca storefrontProductWhere / previzualizarea: magazinul, activ, neascuns, aprobat
function publicProducts(where) {
  return data.products
    .filter((p) => p.serviceId === where.serviceId && (p.isActive ?? true) && !p.isHidden && (p.moderationStatus ?? "APPROVED") === where.moderationStatus)
    .filter((p) => !where.id || (typeof where.id === "string" ? p.id === where.id : where.id.in.includes(p.id)))
    .filter((p) => !where.category || p.category === where.category)
    .filter((p) => !where.vendorCollectionItems || (p.inCollections || []).includes(where.vendorCollectionItems.some.collectionId))
    .filter((p) => !where.storeCategories || (p.cats || []).some((c) => where.storeCategories.some.categoryId.in.includes(c)));
}
const productRow = (p) => ({
  id: p.id, serviceId: p.serviceId, title: p.id, images: [], priceCents: 1000, currency: "RON", orderMode: null,
  availability: p.availability || "READY", readyQty: p.readyQty ?? 1, category: p.category || null, styleTags: [], occasionTags: [],
  acceptsCustom: false, optionsSchema: null,
  // starea de publicare + stocul (câmpurile cerute de regulile coșului, ca în select-ul real)
  isActive: p.isActive ?? true, isHidden: Boolean(p.isHidden), moderationStatus: p.moderationStatus ?? "APPROVED",
  stockScope: "PRODUCT", variantPoolQty: null, customSchema: [], repeatedGroups: [], leadTimeDays: null,
});

// domeniul simulat -> magazin, ca domainService.resolveStoreByHost (aprobat + conectat); restul: necunoscut
const HOSTS = { "atelier-test.ro": "s1", "alt-magazin.ro": "s2" };
mock.module("../services/domains/domainService.js", {
  namedExports: {
    // adresa Artfest Studio (artfestStoreAddress.js): aici fără domenii proprii permise de plan
    planAllowedStoreServices: async () => [],
    resolveStoreByHost: async ({ host, db, env, now }) => {
      const serviceId = HOSTS[host];
      if (!serviceId) return { state: "unknown" };
      const result = await service.resolvePublicStore(serviceId, { db, env, now });
      if (result.state === "live") return { ...result, canonicalHost: host };
      return result.state === "suspended" ? { state: "suspended", canonicalHost: host } : { state: "unknown" };
    },
  },
});

mock.module("../db.js", { namedExports: { prisma }, defaultExport: prisma });

let server;
let base;
let service;

before(async () => {
  const { default: routes } = await import("./vendorStoreBuilderRoutes.js");
  const { default: storefront } = await import("./storefrontRoutes.js");
  service = await import("../services/storeBuilder/independentStoreService.js");
  (await import("../services/storeCategories/storeCategoryService.js")).setStoreCategoriesSupportedForTests(true);
  const app = express();
  app.use(express.json(), cookieParser());
  app.use("/api/vendors/me/store-builder", routes);
  app.use("/api/storefront", storefront);
  server = http.createServer(app).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}/api/vendors/me/store-builder`;
});
after(() => server.close());

beforeEach(() => {
  tables = "ready";
  process.env.STORE_BUILDER_ENABLED = "true";
  process.env.STORE_BUILDER_PUBLISH_ENABLED = "true";
  const user = (id, role = "VENDOR") => ({ id, role, status: "ACTIVE", locked: false, tokenVersion: 0 });
  const store = (id, vendorId, extra) => ({
    id, vendorId, typeCode: "products", isActive: true, status: "ACTIVE",
    profile: { slug: id, displayName: `Magazin ${id}`, logoUrl: `https://cdn.test/logo-${id}.jpg`, coverUrl: null }, ...extra,
  });
  data = {
    users: [user("u1"), user("u2"), user("client", "USER")],
    vendors: ["1", "2"].map((n) => ({ id: `v${n}`, userId: `u${n}`, isActive: true, displayName: `Vendor ${n}` })),
    services: [store("s1", "v1"), store("s1b", "v1"), store("s2", "v2"), store("photo", "v1", { typeCode: "photography" })],
    products: [
      { id: "p1", serviceId: "s1", cats: ["sc1sub"], category: "cadouri", inCollections: ["c1"] },
      { id: "pEpuizat", serviceId: "s1", availability: "SOLD_OUT", readyQty: 0, cats: ["sc1"] },
      { id: "pAscuns", serviceId: "s1", isHidden: true, cats: ["sc1"] },
      { id: "pNeaprobat", serviceId: "s1", moderationStatus: "PENDING", cats: ["sc1"] },
      { id: "pInactiv", serviceId: "s1", isActive: false },
      { id: "pInCategoriaAscunsa", serviceId: "s1", cats: ["scAscunsa"] },
      { id: "p1b", serviceId: "s1b" },
      { id: "p2", serviceId: "s2", cats: ["scAltul"] },
    ],
    collections: [
      { id: "c1", vendorId: "v1", title: "A mea", ownItems: 1 },
      { id: "cAltii", vendorId: "v1", title: "Doar produsele altora", ownItems: 0 },
      { id: "c2", vendorId: "v2", title: "A altuia", ownItems: 1 },
    ],
    storeCategories: [
      { id: "sc1", serviceId: "s1", parentId: null, name: "Cani", slug: "cani", sortOrder: 0, isVisible: true },
      { id: "sc1sub", serviceId: "s1", parentId: "sc1", name: "Pictate", slug: "pictate", sortOrder: 0, isVisible: true },
      { id: "scAltul", serviceId: "s2", parentId: null, name: "Altul", slug: "altul", sortOrder: 0, isVisible: true },
      { id: "scAscunsa", serviceId: "s1", parentId: null, name: "Ascunsă", slug: "ascunsa", sortOrder: 1, isVisible: false },
    ],
    subscriptions: [],
    sites: [],
    versions: [],
  };
});

async function call(method, path, body, userId = "u1") {
  const user = data.users.find((u) => u.id === userId);
  const token = user && jwt.sign({ sub: user.id, role: user.role, tv: 0 }, process.env.JWT_SECRET);
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { cookie: `token=${token}`, authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

function subscribe(code, { endAt = new Date(Date.now() + 20 * DAY), status = "active", capabilities = { ownStorefront: true } } = {}) {
  data.subscriptions = [{
    id: "sub1", vendorId: "v1", status, stripeSubscriptionId: "sub_x", endAt,
    startAt: new Date(Date.now() - 40 * DAY), createdAt: new Date(Date.now() - 40 * DAY), updatedAt: new Date(),
    plan: { id: code, code, name: code, commissionBps: 1000, meta: { capabilities } },
  }];
}

const create = async (id = "s1") => (await call("POST", `/${id}`, { templateKey: "elegant" })).body.site;
const edited = (site, text) => ({ ...site.config, footer: { text } });

test("oprit prin flag: 404 pentru orice rută, fără citiri", async () => {
  delete process.env.STORE_BUILDER_ENABLED;
  assert.equal((await call("GET", "/")).body.error, "store_builder_disabled");
  assert.equal((await service.resolvePublicStore("s1")).state, "unavailable");
});

test("accesul cere un vânzător autentificat", async () => {
  assert.equal((await call("GET", "/", null, "nimeni")).status, 401);
  assert.equal((await call("GET", "/", null, "client")).status, 403);
});

test("vânzătorul vede și modifică doar magazinele lui de produse", async () => {
  const list = await call("GET", "/");
  assert.deepEqual(list.body.stores.map((s) => s.serviceId), ["s1", "s1b"]);

  await call("POST", "/s2", { templateKey: "creativ" }, "u2");
  const { draftConfig: config, draftRevision } = data.sites[0];
  const before = structuredClone(data.sites);
  for (const [method, path, body] of [
    ["GET", "/s2"],
    ["POST", "/s2", { templateKey: "elegant" }],
    ["PUT", "/s2/draft", { revision: draftRevision, config }],
    ["POST", "/s2/publish", { revision: draftRevision }],
    ["POST", "/s2/unpublish"],
    ["GET", "/photo"],
    ["GET", "/inexistent"],
  ]) {
    const r = await call(method, path, body);
    assert.deepEqual([r.status, r.body.error], [404, "store_not_found"], `${method} ${path}`);
  }
  assert.deepEqual(data.sites, before);
});

test("Basic alege șablonul și previzualizează, dar NU salvează designul pe server și nu publică", async () => {
  const site = await create();
  const opened = await call("GET", "/s1");
  assert.deepEqual(
    [opened.body.access.canEdit, opened.body.access.canPreview, opened.body.access.canSaveDesign, opened.body.access.canPublish],
    [true, true, false, false]
  );

  // salvarea designului personalizat: refuzată în backend, ciorna rămâne exact cea inițială
  const before = structuredClone(data.sites);
  const denied = await call("PUT", "/s1/draft", { revision: 1, config: edited(site, "Salut") });
  assert.deepEqual([denied.status, denied.body.error, denied.body.upgradeUrl], [403, "design_plan_required", "/setari?tab=subscription"]);
  assert.match(denied.body.message, /Pro și Business/);
  assert.deepEqual(data.sites, before, "nicio scriere");

  // previzualizarea (ciorna implicită a șablonului) merge; previzualizarea știe că designul nu se poate salva
  const preview = await call("GET", "/s1/site");
  assert.deepEqual([preview.status, preview.body.draft.canSaveDesign], [200, false]);

  const published = await call("POST", "/s1/publish", { revision: 1 });
  assert.deepEqual([published.status, published.body.error], [403, "plan_required"]);
  assert.equal(data.versions.length, 0);
});

test("Pro și Business salvează designul; după revenirea la Basic ciorna salvată rămâne intactă", async () => {
  for (const plan of ["pro", "business"]) {
    data.sites = [];
    subscribe(plan);
    const site = await create();
    assert.equal((await call("GET", "/s1")).body.access.canSaveDesign, true, plan);
    const saved = await call("PUT", "/s1/draft", { revision: 1, config: edited(site, `Design ${plan}`) });
    assert.deepEqual([saved.status, saved.body.site.draftRevision], [200, 2], plan);
  }

  // înapoi pe Basic: designul salvat cu Business se vede și se previzualizează, dar nu se mai modifică
  data.subscriptions = [];
  const opened = await call("GET", "/s1");
  assert.deepEqual([opened.body.site.config.footer.text, opened.body.access.canSaveDesign], ["Design business", false]);
  const kept = structuredClone(data.sites);
  const denied = await call("PUT", "/s1/draft", { revision: 2, config: { ...opened.body.site.config, footer: { text: "schimbat" } } });
  assert.equal(denied.body.error, "design_plan_required");
  assert.deepEqual(data.sites, kept, "configurația salvată nu se schimbă");
  assert.equal((await call("GET", "/s1/site")).body.config.footer.text, "Design business");
  // retragerea publicării rămâne permisă oricând (regula existentă)
  assert.equal((await call("POST", "/s1/unpublish")).status, 200);

  // reactivare Pro: salvarea merge din nou, pe aceeași revizie
  subscribe("pro");
  assert.equal((await call("PUT", "/s1/draft", { revision: 2, config: { ...opened.body.site.config, footer: { text: "din nou" } } })).status, 200);
});

test("crearea repetată păstrează ciorna; șablon necunoscut refuzat", async () => {
  subscribe("pro");
  const site = await create();
  await call("PUT", "/s1/draft", { revision: 1, config: edited(site, "Munca mea") });
  const again = await call("POST", "/s1", { templateKey: "creativ" });
  assert.deepEqual([again.status, again.body.site.config.footer.text], [200, "Munca mea"]);
  assert.equal((await call("POST", "/s1b", { templateKey: "constructor" })).body.error, "invalid_template");
});

test("Pro și Business publică doar când funcția e în plan și publicarea e pornită", async () => {
  await create();
  for (const plan of ["pro", "business"]) {
    subscribe(plan, { capabilities: {} });
    assert.equal((await call("POST", "/s1/publish", { revision: 1 })).body.error, "not_launched");
    subscribe(plan);
    process.env.STORE_BUILDER_PUBLISH_ENABLED = "false";
    assert.equal((await call("POST", "/s1/publish", { revision: 1 })).body.error, "not_launched");
    process.env.STORE_BUILDER_PUBLISH_ENABLED = "true";
    assert.equal((await call("POST", "/s1/publish", { revision: 1 })).status, 200);
  }
  assert.equal(data.versions.length, 1, "aceeași ciornă nu creează o versiune nouă");
});

test("ciorna nu schimbă magazinul publicat până la o nouă publicare", async () => {
  subscribe("pro");
  const site = await create();
  await call("PUT", "/s1/draft", { revision: 1, config: edited(site, "v1") });
  await call("POST", "/s1/publish", { revision: 2 });
  const saved = await call("PUT", "/s1/draft", { revision: 2, config: edited(site, "v2") });
  assert.equal(saved.body.site.hasUnpublishedChanges, true);

  let pub = await service.resolvePublicStore("s1");
  assert.deepEqual([pub.state, pub.version, pub.config.footer.text], ["live", 1, "v1"]);

  assert.equal((await call("POST", "/s1/publish", { revision: 2 })).body.error, "draft_conflict");
  await call("POST", "/s1/publish", { revision: 3 });
  pub = await service.resolvePublicStore("s1");
  assert.deepEqual([pub.version, pub.config.footer.text], [2, "v2"]);
  assert.equal(data.versions[0].config.footer.text, "v1", "versiunea veche rămâne neschimbată");
  assert.equal((await service.resolvePublicStore("s1b")).state, "unavailable");
});

test("expirarea: grația păstrează magazinul, apoi se suspendă fără pierderi și revine", async () => {
  subscribe("pro");
  await create();
  await call("POST", "/s1/publish", { revision: 1 });
  const before = structuredClone([data.sites, data.versions]);

  subscribe("pro", { status: "past_due", endAt: new Date(Date.now() - 2 * DAY) });
  assert.equal((await service.resolvePublicStore("s1")).state, "live");
  subscribe("pro", { status: "past_due", endAt: new Date(Date.now() - 4 * DAY) });
  assert.deepEqual(await service.resolvePublicStore("s1"), { state: "suspended" });
  assert.equal((await call("GET", "/s1")).body.access.canEdit, true);
  assert.deepEqual([data.sites, data.versions], before);
  subscribe("pro");
  assert.equal((await service.resolvePublicStore("s1")).state, "live");
});

test("magazin inactiv sau retras: publicul nu îl vede", async () => {
  subscribe("pro");
  await create();
  data.services[0].isActive = false;
  assert.equal((await call("POST", "/s1/publish", { revision: 1 })).body.error, "store_inactive");
  data.services[0].isActive = true;
  await call("POST", "/s1/publish", { revision: 1 });
  data.vendors[0].isActive = false;
  assert.equal((await service.resolvePublicStore("s1")).state, "unavailable");
  data.vendors[0].isActive = true;
  data.subscriptions = [];
  assert.equal((await call("POST", "/s1/unpublish")).body.site.status, "UNPUBLISHED");
  subscribe("pro");
  assert.equal((await service.resolvePublicStore("s1")).state, "unavailable");
});

test("revizie veche: 409, fără suprascriere", async () => {
  subscribe("pro");
  const site = await create();
  await call("PUT", "/s1/draft", { revision: 1, config: edited(site, "fila A") });
  const stale = await call("PUT", "/s1/draft", { revision: 1, config: edited(site, "fila B") });
  assert.deepEqual([stale.status, stale.body.error, stale.body.currentRevision], [409, "draft_conflict", 2]);
  assert.equal(data.sites[0].draftConfig.footer.text, "fila A");
  assert.equal((await call("PUT", "/s1/draft", { config: site.config })).body.error, "invalid_revision");
});

test("produse, colecții și imagini: doar ale acestui magazin; cele deja salvate nu blochează", async () => {
  subscribe("pro"); // meniul se poate modifica doar pe Pro / Business: așa ajungem la verificarea referințelor
  const site = await create();
  const save = (revision, change) => {
    const config = structuredClone(site.config);
    change(config, (type) => config.sections.find((s) => s.type === type).settings);
    return call("PUT", "/s1/draft", { revision, config });
  };
  for (const change of [
    (_c, s) => (s("featured_products").productIds = ["p2"]),
    (_c, s) => (s("featured_products").productIds = ["p1", "p1b"]),
    (_c, s) => (s("collections").collectionIds = ["c2"]),
    (c) => c.navigation.push({ label: "X", target: { type: "collection", ref: "c2" } }),
    (c) => c.navigation.push({ label: "X", target: { type: "storeCategory", ref: "scAltul" } }),
    (c) => (c.navigation[0].children = [{ label: "X", target: { type: "storeCategory", ref: "inexistenta" } }]),
    (c) => (c.branding.logoUrl = "https://extern.test/a.jpg"),
    (c) => (c.branding.logoUrl = "https://cdn.test/products/u2/a.jpg"),
  ]) assert.equal((await save(1, change)).body.error, "invalid_reference");

  const good = (c, s) => {
    s("featured_products").productIds = ["p1"];
    s("collections").collectionIds = ["c1"];
    s("hero").imageUrl = "https://cdn.test/products/u1/banner.jpg";
    c.branding.logoUrl = "https://cdn.test/logo-s1.jpg";
  };
  assert.equal((await save(1, good)).status, 200);
  data.products = [];
  assert.equal((await save(2, good)).status, 200);
});

test("meniul personalizat: doar Pro / Business; pe Basic meniul salvat rămâne intact (fără salvări); la reactivare redevine editabil", async () => {
  const withMenu = (config) => ({
    ...config,
    navigation: [
      ...config.navigation,
      { label: "Categorii", target: { type: "products" }, children: [{ label: "Cani", target: { type: "storeCategory", ref: "sc1" } }] },
    ],
  });

  // Basic: nici meniul, nici restul designului nu se salvează pe server
  const site = await create();
  assert.equal((await call("GET", "/s1")).body.access.canCustomizeMenu, false);
  const denied = await call("PUT", "/s1/draft", { revision: 1, config: withMenu(site.config) });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error, "design_plan_required");
  assert.equal((await call("PUT", "/s1/draft", { revision: 1, config: edited(site, "text") })).body.error, "design_plan_required");

  // Pro: meniu cu submeniu și categorie individuală proprie
  subscribe("pro");
  assert.equal((await call("GET", "/s1")).body.access.canCustomizeMenu, true);
  const custom = withMenu({ ...site.config, footer: { text: "text" } });
  const saved = await call("PUT", "/s1/draft", { revision: 1, config: custom });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.site.config.navigation.at(-1).children[0].target.ref, "sc1");

  // revenire la Basic: meniul personalizat rămâne salvat; nicio modificare a designului nu se mai salvează
  data.subscriptions = [];
  assert.deepEqual((await call("GET", "/s1")).body.site.config.navigation, custom.navigation);
  assert.equal((await call("PUT", "/s1/draft", { revision: 2, config: { ...custom, footer: { text: "alt text" } } })).body.error, "design_plan_required");
  assert.equal((await call("PUT", "/s1/draft", { revision: 2, config: { ...custom, navigation: site.config.navigation } })).body.error, "design_plan_required");
  assert.deepEqual((await call("GET", "/s1")).body.site.config.navigation, custom.navigation);

  // reactivare: configurația anterioară redevine editabilă
  subscribe("business");
  assert.equal((await call("PUT", "/s1/draft", { revision: 2, config: { ...custom, navigation: site.config.navigation } })).status, 200);
});

test("previzualizare privată: doar produsele propriului magazin, indiferent de marketplaceStatus; categorii proprii", async () => {
  data.services[0].marketplaceStatus = "INDEPENDENT_ONLY"; // nu contează pentru previzualizare
  data.products.push(
    { id: "pCana", serviceId: "s1", cats: ["sc1sub"] },
    { id: "pAscuns", serviceId: "s1", isHidden: true },
    { id: "pNeaprobat", serviceId: "s1", moderationStatus: "PENDING" }
  );
  const all = await call("GET", "/s1/preview");
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.products.map((p) => p.id).sort(), ["p1", "pCana", "pEpuizat", "pInCategoriaAscunsa"], "conformitatea rămâne: ascunse / neaprobate nu apar");
  assert.equal(all.body.products[0].price, 10);
  assert.deepEqual(all.body.storeCategories.map((c) => [c.id, c.children.map((x) => x.id)]), [["sc1", ["sc1sub"]]]);
  assert.equal(all.body.publicCustomization, false, "Basic: personalizarea nu apare public");

  // categoria principală include subcategoriile; o categorie a altui magazin => nimic
  assert.deepEqual((await call("GET", "/s1/preview?category=sc1")).body.products.map((p) => p.id).sort(), ["p1", "pCana", "pEpuizat"]);
  assert.deepEqual((await call("GET", "/s1/preview?category=scAltul")).body.products, []);

  // magazinul altui furnizor / alt utilizator => 404
  assert.equal((await call("GET", "/s2/preview")).status, 404);
  assert.equal((await call("GET", "/s1/preview", undefined, "u2")).status, 404);

  subscribe("pro");
  assert.equal((await call("GET", "/s1/preview")).body.publicCustomization, true);
});

test("public: meniul personalizat nu e servit fără drept Pro / Business", () => {
  const config = { templateKey: "elegant", navigation: [{ label: "X", target: { type: "storeCategory", ref: "sc1" } }] };
  assert.deepEqual(service.publicNavigation(config, true, new Set(["sc1"])), config.navigation);
  // categoria ascunsă / ștearsă: elementul nu se servește (fără link mort), configurația rămâne
  assert.deepEqual(service.publicNavigation(config, true, new Set()), []);
  assert.equal(config.navigation.length, 1);
  const standard = service.publicNavigation(config, false, new Set(["sc1"]));
  assert.ok(standard.length > 0 && standard.every((i) => i.target.type !== "storeCategory" && !i.children));
});

test("conținut nesigur refuzat, cu câmpul exact", async () => {
  const site = await create();
  const r = await call("PUT", "/s1/draft", { revision: 1, config: edited(site, "<script>x</script>") });
  assert.deepEqual([r.status, r.body.error, r.body.issues[0].path], [400, "invalid_config", "footer.text"]);
  assert.equal(data.sites[0].draftRevision, 1);
});

test("colecțiile fără produse proprii nu apar în magazinul independent", async () => {
  const { body } = await call("GET", "/s1");
  assert.deepEqual(body.content.collections.map((c) => c.id), ["c1"]);
  assert.equal(body.content.categories, undefined, "taxonomia generală Artfest nu mai ajunge la magazinul independent");
});

test("migrație neaplicată sau client negenerat: 503 clar; ștergerea contului nu e blocată", async () => {
  for (const state of ["missing", "no_client"]) {
    tables = state;
    assert.equal((await call("GET", "/")).status, 503, state);
    assert.equal((await call("POST", "/s1", { templateKey: "elegant" })).body.error, "store_builder_unavailable");
    assert.equal(await service.storeBuilderTablesReady(), false);
  }
  tables = "ready";
  assert.equal(await service.storeBuilderTablesReady(), true);
});

test("ștergerea contului elimină doar configurațiile vânzătorului", async () => {
  await create();
  await call("POST", "/s2", { templateKey: "elegant" }, "u2");
  assert.equal(await service.eraseVendorStores("v1"), 1);
  assert.deepEqual(data.sites.map((s) => s.serviceId), ["s2"]);
});

/* ===================== Storefront: previzualizare completă (ciorna) + magazinul public (publicat) ===================== */

const pub = async (path) => {
  const res = await fetch(`${base.replace("/vendors/me/store-builder", "/storefront")}${path}`);
  return { status: res.status, headers: res.headers, body: await res.json() };
};
const ids = (list) => list.map((p) => p.id).sort();

test("coșul de previzualizare: doar proprietarul, orice plan (și Basic), fără comenzi sau scrieri", async () => {
  await create(); // Basic
  const before = structuredClone([data.sites, data.versions, data.products]);
  const res = await call("POST", "/s1/site/cart", { lines: [{ productId: "p1", qty: 1 }, { productId: "p2", qty: 1 }] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([res.body.preview, res.body.checkout.available], [true, false]);
  assert.deepEqual(res.body.lines.map((l) => [l.productId, l.status]), [["p1", "ok"], ["p2", "unavailable"]]);
  assert.deepEqual(structuredClone([data.sites, data.versions, data.products]), before);
  // Basic nu are magazin public, deci nici coș public
  assert.equal((await fetch(`${base.replace("/vendors/me/store-builder", "/storefront")}/cart?host=atelier-test.ro`, { method: "POST", headers: { "content-type": "application/json" }, body: "{\"lines\":[]}" })).status, 404);
  // alt vânzător / client / anonim: nu
  assert.equal((await call("POST", "/s1/site/cart", { lines: [] }, "u2")).status, 404);
  assert.equal((await call("POST", "/s1/site/cart", { lines: [] }, "client")).status, 403);
  assert.equal((await call("POST", "/s1/site/cart", { lines: [] }, "nimeni")).status, 401);
  assert.equal((await call("POST", "/s1/site/cart", { lines: "x" })).body.error, "invalid_cart");
});

test("previzualizarea completă funcționează fără domeniu, e privată și neindexabilă", async () => {
  assert.equal(Object.values(HOSTS).includes("s1b"), false, "s1b nu are niciun domeniu");
  const none = await call("GET", "/s1b/site");
  assert.deepEqual([none.status, none.body.error], [404, "site_not_configured"]);

  subscribe("pro");
  const site = await create("s1b");
  await call("PUT", "/s1b/draft", { revision: 1, config: edited(site, "Fără domeniu") });
  const res = await fetch(`${base}/s1b/site`, { headers: { cookie: `token=${jwt.sign({ sub: "u1", role: "VENDOR", tv: 0 }, process.env.JWT_SECRET)}` } });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.config.footer.text, "Fără domeniu", "ciorna salvată, nepublicată");
  assert.equal(body.draft.published, false);
  assert.match(res.headers.get("x-robots-tag"), /noindex/);
  assert.match(res.headers.get("cache-control"), /private, no-store/);

  // altcineva: nici ciorna, nici produsele (404, fără să afle dacă magazinul există)
  for (const path of ["/s1b/site", "/s1b/site/products", "/s1b/site/products/p1b"]) {
    assert.equal((await call("GET", path, null, "u2")).status, 404, path);
    assert.equal((await call("GET", path, null, "client")).status, 403, path);
    assert.equal((await call("GET", path, null, "nimeni")).status, 401, path);
  }
});

test("catalogul: doar produsele publice ale magazinului; categorii ascunse / străine și produse străine = 404", async () => {
  subscribe("pro");
  await create();
  const all = await call("GET", "/s1/site/products");
  assert.deepEqual(ids(all.body.items), ["p1", "pEpuizat", "pInCategoriaAscunsa"], "fără ascuns / neaprobat / inactiv / alt magazin");
  assert.equal(all.body.total, 3);
  assert.equal(all.body.items.find((p) => p.id === "pEpuizat").availability, "SOLD_OUT");

  const root = await call("GET", "/s1/site/products?categorie=cani");
  assert.deepEqual(ids(root.body.items), ["p1", "pEpuizat"], "categoria principală include subcategoriile");
  assert.equal(root.body.filter.category.slug, "cani");
  const sub = await call("GET", "/s1/site/products?categorie=pictate");
  assert.deepEqual([ids(sub.body.items), sub.body.filter.root.slug], [["p1"], "cani"]);

  for (const q of ["categorie=ascunsa", "categorie=altul", "categorie=nu-exista", "colectie=c2", "colectie=nu-exista"]) {
    assert.equal((await call("GET", `/s1/site/products?${q}`)).status, 404, q);
  }
  assert.deepEqual(ids((await call("GET", "/s1/site/products?colectie=c1")).body.items), ["p1"]);
  // ?tip= (categoriile generale Artfest) nu e un filtru al magazinului independent: ignorat
  assert.deepEqual(ids((await call("GET", "/s1/site/products?tip=cadouri")).body.items), ids(all.body.items));
  assert.equal(all.body.items.some((p) => "artfestCategory" in p || "category" in p), false, "fără categoria Artfest în răspuns");

  const product = await call("GET", "/s1/site/products/p1");
  assert.deepEqual([product.status, product.body.product.storeCategories.map((c) => c.slug)], [200, ["pictate"]]);
  for (const id of ["p2", "pAscuns", "pNeaprobat", "pInactiv", "nu-exista"]) {
    assert.equal((await call("GET", `/s1/site/products/${id}`)).status, 404, id);
  }
});

test("prețul pe domeniul propriu: promoțiile Artfest / din marketplace NU se aplică", async () => {
  subscribe("pro");
  await create();
  // colecție Artfest cu 30% pe orice produs (finanțată din comision) + Produsul zilei acceptat de vânzător
  data.artfestCollections = [{ id: "artfest", title: "Promo Artfest", rules: {}, promoEnabled: true, promoPercent: 30, isActive: true }];
  data.features = [{ id: "f1", type: "PRODUCT_OF_DAY", productId: "p1", startsAt: new Date(Date.now() - DAY), endsAt: new Date(Date.now() + DAY), vendorDiscountPercent: 20, vendorDiscountStatus: "ACCEPTED", platformDiscountPercent: 0 }];
  const list = await call("GET", "/s1/site/products");
  for (const p of list.body.items) {
    assert.deepEqual([p.priceCents, p.hasDiscount, p.price], [1000, false, 10], p.id);
    assert.equal(p.promoFundingSource, undefined, "detaliile de finanțare nu se trimit");
  }
  const one = await call("GET", "/s1/site/products/p1");
  assert.deepEqual([one.body.product.priceCents, one.body.product.hasDiscount], [1000, false]);
});

test("Basic: previzualizarea folosește meniul standard și fără categoriile magazinului (rămân salvate)", async () => {
  await create();
  const site = await call("GET", "/s1/site");
  assert.deepEqual(site.body.storeCategories, []);
  assert.deepEqual(site.body.config.navigation.map((i) => i.target.type), ["home", "products", "about", "contact"]);
  assert.equal((await call("GET", "/s1/site/products?categorie=cani")).status, 404);
  subscribe("pro");
  const pro = await call("GET", "/s1/site");
  assert.deepEqual(pro.body.storeCategories.map((c) => [c.slug, c.children.map((x) => x.slug)]), [["cani", ["pictate"]]], "fără categoria ascunsă");
});

test("public: doar versiunea publicată pe domeniul aprobat; ciorna nu apare; nepublicat / necunoscut / suspendat", async () => {
  subscribe("pro");
  const site = await create();
  assert.deepEqual([(await pub("/site?host=atelier-test.ro")).status], [404], "nepublicat: necunoscut");

  await call("PUT", "/s1/draft", { revision: 1, config: edited(site, "publicat") });
  await call("POST", "/s1/publish", { revision: 2 });
  await call("PUT", "/s1/draft", { revision: 2, config: edited(site, "CIORNA nepublicata") });

  const live = await pub("/site?host=atelier-test.ro");
  assert.equal(live.status, 200);
  assert.equal(live.body.config.footer.text, "publicat");
  assert.ok(!JSON.stringify(live.body).includes("CIORNA"), "modificările nepublicate nu ajung la clienți");
  assert.equal(live.body.store.serviceId, "s1");
  assert.deepEqual(live.body.storeCategories.map((c) => c.slug), ["cani"]);
  assert.match(live.headers.get("cache-control"), /public, max-age=60/);
  assert.equal((await call("GET", "/s1/site")).body.config.footer.text, "CIORNA nepublicata", "previzualizarea arată ciorna");

  assert.deepEqual(ids((await pub("/products?host=atelier-test.ro")).body.items), ["p1", "pEpuizat", "pInCategoriaAscunsa"]);
  assert.equal((await pub("/products/p1?host=atelier-test.ro")).body.product.id, "p1");
  assert.equal((await pub("/products/p2?host=atelier-test.ro")).status, 404, "produsul altui magazin, pe acest domeniu");
  assert.equal((await pub("/products?host=atelier-test.ro&categorie=altul")).status, 404);

  // domeniu necunoscut: niciun magazin (nici măcar al altcuiva)
  for (const host of ["necunoscut.ro", "", "alt-magazin.ro"]) {
    const r = await pub(`/site?host=${host}`);
    assert.deepEqual([r.status, r.body], [404, { ok: false, state: "unknown" }], host || "(gol)");
    assert.equal((await pub(`/products?host=${host}`)).status, 404);
  }

  // suspendat după grație: 410; configurația rămâne și revine la reactivare
  const before = structuredClone([data.sites, data.versions]);
  subscribe("pro", { status: "past_due", endAt: new Date(Date.now() - 4 * DAY) });
  assert.deepEqual([(await pub("/site?host=atelier-test.ro")).status, (await pub("/products?host=atelier-test.ro")).status], [410, 410]);
  assert.equal((await call("GET", "/s1/site")).status, 200, "previzualizarea rămâne disponibilă proprietarului");
  assert.deepEqual([data.sites, data.versions], before);
  subscribe("pro");
  assert.equal((await pub("/site?host=atelier-test.ro")).status, 200);

  // coșul public: doar produsele acestui magazin, prețuri și stoc de pe server; nicio scriere
  const cartBefore = structuredClone([data.sites, data.versions, data.products]);
  const postCart = (host, lines) =>
    fetch(`${base.replace("/vendors/me/store-builder", "/storefront")}/cart?host=${host}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ lines }),
    }).then(async (r) => ({ status: r.status, headers: r.headers, body: await r.json() }));
  const cart = await postCart("atelier-test.ro", [{ productId: "p1", qty: 1, seenUnitPriceCents: 1000 }, { productId: "p2", qty: 1 }]);
  assert.equal(cart.status, 200);
  assert.match(cart.headers.get("cache-control"), /no-store/);
  assert.deepEqual(cart.body.lines.map((l) => [l.productId, l.status]), [["p1", "ok"], ["p2", "unavailable"]], "produsul altui magazin nu intră în coș");
  assert.deepEqual([cart.body.summary.totalCents, cart.body.preview, cart.body.checkout.available], [1000, false, false]);
  // stocul comun: o singură bucată în stoc -> cantitatea cerută se reduce
  assert.deepEqual((await postCart("atelier-test.ro", [{ productId: "p1", qty: 2 }])).body.lines.map((l) => [l.status, l.qty]), [["adjusted", 1]]);
  assert.deepEqual(structuredClone([data.sites, data.versions, data.products]), cartBefore);
  // abonament expirat / suspendat: fără coș
  subscribe("pro", { status: "past_due", endAt: new Date(Date.now() - 4 * DAY) });
  assert.equal((await postCart("atelier-test.ro", [])).status, 410);
  subscribe("pro");

  // retras: nu mai e public, ciorna rămâne
  await call("POST", "/s1/unpublish");
  assert.equal((await postCart("atelier-test.ro", [])).status, 404, "nepublicat: fără coș");
  assert.equal((await pub("/site?host=atelier-test.ro")).status, 404);
  assert.equal((await call("GET", "/s1/site")).body.config.footer.text, "CIORNA nepublicata");
});

test("schimbarea șablonului păstrează meniul și conținutul; designul e al magazinului, nu al domeniului", async () => {
  subscribe("pro");
  const site = await create();
  const navigation = [{ label: "Căni", target: { type: "storeCategory", ref: "sc1" }, children: [{ label: "Pictate", target: { type: "storeCategory", ref: "sc1sub" } }] }];
  await call("PUT", "/s1/draft", { revision: 1, config: { ...site.config, navigation, templateKey: "creativ" } });
  const saved = (await call("GET", "/s1/site")).body.config;
  assert.deepEqual([saved.templateKey, saved.navigation], ["creativ", navigation]);
  // aceeași configurație servită pe domeniu după publicare; „domeniul” nu apare în configurație
  await call("POST", "/s1/publish", { revision: 2 });
  const live = (await pub("/site?host=atelier-test.ro")).body.config;
  assert.deepEqual([live.templateKey, live.navigation], ["creativ", navigation]);
  assert.ok(!JSON.stringify(data.sites).includes("atelier-test.ro"));
});

test("categoriile pe site: doar cele individuale, cu numărul de produse PUBLICE; meniul vechi spre categorii Artfest nu apare", async () => {
  subscribe("pro");
  const site = await create();
  // element vechi spre taxonomia generală Artfest (acceptat de schema anterioară) + unul spre categoria magazinului
  const navigation = [
    { label: "Flori plușate", target: { type: "category", ref: "cadouri" } },
    { label: "Căni", target: { type: "storeCategory", ref: "sc1" }, children: [{ label: "Decor", target: { type: "category", ref: "cadouri" } }] },
  ];
  await call("PUT", "/s1/draft", { revision: 1, config: { ...site.config, navigation } });
  const preview = (await call("GET", "/s1/site")).body;
  assert.deepEqual(preview.config.navigation, [{ label: "Căni", target: { type: "storeCategory", ref: "sc1" } }]);
  assert.deepEqual(data.sites[0].draftConfig.navigation, navigation, "configurația salvată rămâne neatinsă");
  // „Cani” = p1 (în subcategorie) + pEpuizat; produsele ascunse / neaprobate nu se numără
  const [cani] = preview.storeCategories;
  assert.deepEqual([cani.productCount, cani.children[0].productCount], [2, 1]);
  assert.equal(preview.content.categories, undefined);
  assert.equal(preview.platformCredit, false, "plan plătit: fără mențiunea Artfest");

  await call("POST", "/s1/publish", { revision: 2 });
  const live = (await pub("/site?host=atelier-test.ro")).body;
  assert.deepEqual(live.config.navigation.map((i) => i.label), ["Căni"]);
  assert.deepEqual([live.storeCategories[0].productCount, live.platformCredit], [2, false]);
  // editorul: aceleași numere
  assert.deepEqual((await call("GET", "/s1/preview")).body.storeCategories.map((c) => c.productCount), [2]);
});

test("mențiunea Artfest: niciuna la Pro și Business plătit, indiferent de configurație (decizie 2026-12-24)", async () => {
  subscribe("pro");
  const site = await create();
  const hidden = { ...site.config, footer: { ...site.config.footer, hidePlatformCredit: true } };
  assert.equal((await call("PUT", "/s1/draft", { revision: 1, config: hidden })).status, 200);
  assert.equal((await call("GET", "/s1")).body.access.canHidePlatformCredit, true, "Pro: fără mențiune");
  assert.equal((await call("GET", "/s1/site")).body.platformCredit, false);

  subscribe("business", { capabilities: { ownStorefront: true } });
  assert.equal((await call("GET", "/s1/site")).body.platformCredit, false, "Business: fără mențiune");
  await call("POST", "/s1/publish", { revision: 2 });
  assert.equal((await pub("/site?host=atelier-test.ro")).body.platformCredit, false);
});

test("„Accesează site-ul public”: doar proprietarul, doar cu domeniu aprobat + magazin publicat", async () => {
  subscribe("pro");
  await create();
  assert.deepEqual((await call("GET", "/s1/public-site")).body, { publicSite: null }, "nepublicat");
  await call("POST", "/s1/publish", { revision: 1 });
  assert.deepEqual((await call("GET", "/s1/public-site")).body, { publicSite: { hostname: "atelier-test.ro", simulated: true } });
  assert.deepEqual((await call("GET", "/s1b/public-site")).body, { publicSite: null }, "magazin fără domeniu");
  assert.equal((await call("GET", "/s1/public-site", null, "u2")).status, 404, "magazinul altcuiva");
  assert.equal((await call("GET", "/s1/public-site", null, "nimeni")).status, 401);
  // suspendat: nu mai e public, deci nici butonul
  subscribe("pro", { status: "past_due", endAt: new Date(Date.now() - 4 * DAY) });
  assert.deepEqual((await call("GET", "/s1/public-site")).body, { publicSite: null });
});
