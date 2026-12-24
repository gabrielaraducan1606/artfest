// Categorii individuale + meniul Store Builder + previzualizarea privată, pe PostgreSQL REAL, prin rutele HTTP reale.
// Acoperă: separarea între magazine, asocieri neautorizate, Pro -> Basic -> Pro (fără Admin), păstrarea
// meniului, ștergerea categoriilor fără produse, previzualizarea INDEPENDENT_ONLY și neexpunerea în marketplace.
// Zero rețea externă (fetch blocat), mailer înlocuit.
//
// OPT-IN: rulează doar cu STORECAT_PG_URL spre o bază LOCALĂ de test (127.0.0.1 / localhost, numele conține
// „test”), cu toate migrațiile aplicate (inclusiv 20261216120000_store_categories). Altfel testele se sar.
//
//   STORECAT_PG_URL=postgresql://postgres@127.0.0.1:55443/storecat_test \
//   STORECAT_PRISMA_CLIENT=<director client Prisma generat din schema curentă> \
//   npm run test:backend:file -- src/services/storeCategories/storeCategories.pg.test.js

import { test, mock, before, after } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import crypto from "node:crypto";

const URL_ = process.env.STORECAT_PG_URL || "";
const safe = (() => {
  try {
    const u = new URL(URL_);
    return ["127.0.0.1", "localhost"].includes(u.hostname) && /test/i.test(u.pathname);
  } catch {
    return false;
  }
})();

Object.assign(process.env, {
  DATABASE_URL: safe ? URL_ : "postgresql://test:test@127.0.0.1:5/x",
  DIRECT_URL: safe ? URL_ : "postgresql://test:test@127.0.0.1:5/x",
  NODE_ENV: "test",
  JWT_SECRET: "store-categories-pg-test-secret",
  STORE_BUILDER_ENABLED: "true",
  PRODUCT_AI_MODERATION: "off",
  // lib/openai.js construiește clientul la import și refuză o cheie goală: substitut nefuncțional
  // (rețeaua externă e blocată de preload și de fetch-ul de mai jos; niciun apel AI nu pleacă)
  OPENAI_API_KEY: "sk-artfest-test-placeholder-no-network",
  // adresa publică R2 (doar text: nicio cerere spre R2); imaginile categoriilor = products/<userId>/...
  R2_PUBLIC_BASE_URL: "https://cdn.test.invalid",
});

const skip = safe ? false : "STORECAT_PG_URL lipsește sau nu e o bază locală de test";
const RUN = crypto.randomBytes(4).toString("hex");
const WORD = `zsc${RUN}`;

let db;
let server;
let baseUrl;
let fetchReal;
let jwt;
let S; // storeCategoryService
const F = {};

// tv = tokenVersion (lanțul vânzătorului, requireOwnVendor, îl cere; utilizatorii noi au 0)
const sign = (sub, role) => jwt.sign({ sub, role, tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });

async function http(method, path, { token, body } = {}) {
  const res = await fetchReal(`${baseUrl}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

before(async () => {
  if (skip) return;
  fetchReal = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith(baseUrl || "\0")) return fetchReal(url, init);
    throw new Error(`rețea blocată în test: ${url}`);
  };

  const clientPath = process.env.STORECAT_PRISMA_CLIENT;
  const { PrismaClient } = clientPath ? await import(pathToFileURL(`${clientPath}/index.js`).href) : await import("@prisma/client");
  db = new PrismaClient({ datasources: { db: { url: URL_ } } });

  mock.module(new URL("../../db.js", import.meta.url).href, { namedExports: { prisma: db } });
  const mailerUrl = new URL("../../lib/mailer.js", import.meta.url).href;
  const realMailer = await import(mailerUrl);
  mock.module(mailerUrl, {
    namedExports: Object.fromEntries(
      Object.keys(realMailer).map((k) => [k, typeof realMailer[k] === "function" ? () => Promise.reject(new Error(`mailer real apelat: ${k}`)) : realMailer[k]])
    ),
  });

  const V = await import("../../lib/marketplaceVisibility.js");
  V.setMarketplaceFieldsSupportedForTests(true);
  S = await import("./storeCategoryService.js");
  S.setStoreCategoriesSupportedForTests(true); // clientul de test cunoaște modelele noi
  jwt = (await import("jsonwebtoken")).default;

  await seed();

  const express = (await import("express")).default;
  const app = express();
  app.use(express.json());
  const r = (p) => import(`../../routes/${p}`).then((m) => m.default);
  app.use("/api/vendors/me/store-categories", await r("vendorStoreCategoriesRoutes.js"));
  app.use("/api/vendors/me/store-builder", await r("vendorStoreBuilderRoutes.js"));
  app.use("/api/public", await r("publicProductRoutes.js"));
  app.use("/api/admin", await r("adminProductEditRoutes.js"));
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (skip) return;
  await cleanup().catch((e) => console.error("cleanup", e?.message));
  server?.close();
  S?.setStoreCategoriesSupportedForTests(null);
  await db?.$disconnect();
});

/* ---------------- date de test ---------------- */

const mkUser = (role, tag) => db.user.create({ data: { email: `${tag}-${RUN}@sc-test.invalid`, role, status: "ACTIVE" } });

async function mkStore({ vendor, tag, marketplaceStatus = "ELIGIBLE" }) {
  const service = await db.vendorService.create({
    data: { vendorId: vendor.id, typeId: F.type.id, status: "ACTIVE", isActive: true, marketplaceStatus, title: `Magazin ${tag}` },
  });
  await db.serviceProfile.create({
    data: { serviceId: service.id, displayName: `Magazin ${tag} ${WORD}`, slug: `sc-${tag}-${RUN}`, logoUrl: "https://cdn.test.invalid/logo.png" },
  });
  return { ...service, slug: `sc-${tag}-${RUN}` };
}

const mkProduct = (service, tag) =>
  db.product.create({
    data: {
      serviceId: service.id,
      title: `Produs ${tag} ${WORD}`,
      description: `Descriere ${tag}`,
      priceCents: 5000,
      currency: "RON",
      images: [`https://cdn.test.invalid/${tag}.jpg`],
      category: "decoratiuni_casa",
      isActive: true,
      isHidden: false,
      moderationStatus: "APPROVED",
      availability: "READY",
      readyQty: 3,
    },
  });

async function setPlan(vendor, code) {
  await db.vendorSubscription.deleteMany({ where: { vendorId: vendor.id } });
  if (code === "basic") return;
  await db.vendorSubscription.create({
    data: {
      vendorId: vendor.id,
      planId: F.plans[code].id,
      status: "active",
      startAt: new Date(Date.now() - 86400000),
      endAt: new Date(Date.now() + 30 * 86400000),
    },
  });
}

async function seed() {
  F.type = (await db.serviceType.findUnique({ where: { code: "products" } })) || (await db.serviceType.create({ data: { code: "products", name: "Magazin / Produse" } }));
  F.createdPlans = [];
  F.plans = {};
  for (const code of ["pro", "business"]) {
    let plan = await db.subscriptionPlan.findUnique({ where: { code } });
    if (!plan) {
      plan = await db.subscriptionPlan.create({ data: { code, name: code, priceCents: 14900, features: [], isActive: false } });
      F.createdPlans.push(plan.id);
    }
    F.plans[code] = plan;
  }

  // A: Business, două magazine eligibile
  F.uA = await mkUser("VENDOR", "va");
  F.vA = await db.vendor.create({ data: { userId: F.uA.id, displayName: `Vendor A ${RUN}`, isActive: true } });
  F.sA1 = await mkStore({ vendor: F.vA, tag: "a1" });
  F.sA2 = await mkStore({ vendor: F.vA, tag: "a2" });
  F.pA1 = await mkProduct(F.sA1, "a1");
  F.pA1b = await mkProduct(F.sA1, "a1b");
  F.pA2 = await mkProduct(F.sA2, "a2");

  // B: alt domeniu, magazin exclusiv independent (Pro)
  F.uB = await mkUser("VENDOR", "vb");
  F.vB = await db.vendor.create({ data: { userId: F.uB.id, displayName: `Vendor B ${RUN}`, isActive: true, activityDomain: "OTHER" } });
  F.sB = await mkStore({ vendor: F.vB, tag: "b", marketplaceStatus: "INDEPENDENT_ONLY" });
  F.pB = await mkProduct(F.sB, "b");

  F.admin = await mkUser("ADMIN", "admin");
  F.tokens = { A: sign(F.uA.id, "VENDOR"), B: sign(F.uB.id, "VENDOR"), admin: sign(F.admin.id, "ADMIN") };
  await setPlan(F.vA, "business");
  await setPlan(F.vB, "pro");
}

async function cleanup() {
  const vendorIds = [F.vA?.id, F.vB?.id].filter(Boolean);
  const userIds = [F.uA, F.uB, F.admin].filter(Boolean).map((u) => u.id);
  await db.vendorSubscription.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.product.deleteMany({ where: { service: { vendorId: { in: vendorIds } } } });
  await db.vendor.deleteMany({ where: { id: { in: vendorIds } } }); // magazinele, categoriile și site-urile în cascadă
  await db.user.deleteMany({ where: { id: { in: userIds } } });
  if (F.createdPlans?.length) await db.subscriptionPlan.deleteMany({ where: { id: { in: F.createdPlans } } });
}

// GET /api/public/store/:slug/products întoarce direct lista
const storeProducts = async (slug, q = "") => {
  const res = await http("GET", `/api/public/store/${slug}/products${q}`);
  assert.equal(res.status, 200, res.text.slice(0, 200));
  return Array.isArray(res.json) ? res.json : res.json?.items || [];
};

const cats = (serviceId, token = F.tokens.A) => http("GET", `/api/vendors/me/store-categories/stores/${serviceId}`, { token });
const createCat = (serviceId, body, token = F.tokens.A) => http("POST", `/api/vendors/me/store-categories/stores/${serviceId}`, { token, body });
const setProductCats = (productId, ids, token = F.tokens.A) =>
  http("PUT", `/api/vendors/me/store-categories/products/${productId}`, { token, body: { storeCategoryIds: ids } });

/* ---------------- teste ---------------- */

test("separare: categoriile aparțin magazinului; nicio asociere între magazine sau furnizori", { skip }, async () => {
  const cani = await createCat(F.sA1.id, { name: "Căni" });
  assert.equal(cani.status, 201, cani.text);
  const sameName = await createCat(F.sA2.id, { name: "Căni" });
  assert.equal(sameName.status, 201, "același nume în alt magazin al aceluiași furnizor");
  F.cani = cani.json.item;
  F.caniA2 = sameName.json.item;

  // produs din A2 cu o categorie din A1 => refuzat; produs din A1 => acceptat
  assert.equal((await setProductCats(F.pA2.id, [F.cani.id])).json.error, "invalid_categories");
  assert.equal((await setProductCats(F.pA1.id, [F.cani.id])).status, 200);

  // furnizorul B nu vede, nu creează, nu asociază nimic în magazinele lui A
  assert.equal((await cats(F.sA1.id, F.tokens.B)).status, 404);
  assert.equal((await createCat(F.sA1.id, { name: "Intrus" }, F.tokens.B)).status, 404);
  assert.equal((await setProductCats(F.pA1.id, [], F.tokens.B)).status, 404);
  assert.equal((await setProductCats(F.pB.id, [F.cani.id], F.tokens.B)).json.error, "invalid_categories", "categoria altui furnizor");
  // subcategorie sub părinte din alt magazin => refuzat
  assert.equal((await createCat(F.sA2.id, { name: "Sub", parentId: F.cani.id })).json.error, "invalid_parent");

  const links = await db.productStoreCategory.findMany({ where: { categoryId: F.cani.id } });
  assert.deepEqual(links.map((l) => l.productId), [F.pA1.id]);
});

test("filtrul public pe pagina magazinului din marketplace: doar produsele categoriei (cu subcategorii)", { skip }, async () => {
  const sub = await createCat(F.sA1.id, { name: "Căni mari", parentId: F.cani.id });
  assert.equal(sub.status, 201);
  F.caniMari = sub.json.item;
  await setProductCats(F.pA1b.id, [F.caniMari.id]);

  const list = await http("GET", `/api/public/store/${F.sA1.slug}/store-categories`);
  assert.equal(list.status, 200, list.text);
  assert.deepEqual(list.json.items.map((c) => [c.slug, c.children.map((x) => x.slug)]), [["cani", ["cani-mari"]]]);

  const ids = async (q) => (await storeProducts(F.sA1.slug, q)).map((p) => p.id).sort();
  assert.deepEqual(await ids("?category=cani"), [F.pA1.id, F.pA1b.id].sort());
  assert.deepEqual(await ids("?category=cani-mari"), [F.pA1b.id]);
  assert.deepEqual(await ids("?category=inexistenta"), []);
  assert.deepEqual(await ids(""), [F.pA1.id, F.pA1b.id].sort());
});

test("Pro -> Basic -> Pro: totul rămâne salvat, neadministrabil și invizibil public pe Basic; revine fără Admin", { skip }, async () => {
  // meniul personalizat salvat pe Business
  const created = await http("POST", `/api/vendors/me/store-builder/${F.sA1.id}`, { token: F.tokens.A, body: { templateKey: "elegant" } });
  assert.ok([200, 201].includes(created.status), created.text);
  const site = created.json.site;
  const menu = [
    ...site.config.navigation,
    { label: "Căni", target: { type: "storeCategory", ref: F.cani.id }, children: [{ label: "Mari", target: { type: "storeCategory", ref: F.caniMari.id } }] },
  ];
  const saved = await http("PUT", `/api/vendors/me/store-builder/${F.sA1.id}/draft`, {
    token: F.tokens.A,
    body: { revision: site.draftRevision, config: { ...site.config, navigation: menu } },
  });
  assert.equal(saved.status, 200, saved.text);
  // categoria altui magazin în meniu => refuzată
  const foreign = await http("PUT", `/api/vendors/me/store-builder/${F.sA1.id}/draft`, {
    token: F.tokens.A,
    body: { revision: saved.json.site.draftRevision, config: { ...site.config, navigation: [...menu, { label: "X", target: { type: "storeCategory", ref: F.caniA2.id } }] } },
  });
  assert.equal(foreign.json.error, "invalid_reference");

  // ---- downgrade la Basic
  await setPlan(F.vA, "basic");
  const view = await cats(F.sA1.id);
  assert.equal(view.json.canManage, false);
  assert.equal(view.json.items.length, 1, "categoriile rămân salvate");
  assert.equal((await createCat(F.sA1.id, { name: "Nouă" })).json.error, "plan_required");
  assert.equal((await setProductCats(F.pA1.id, [])).json.error, "plan_required");
  assert.equal((await http("DELETE", `/api/vendors/me/store-categories/stores/${F.sA1.id}/${F.caniMari.id}`, { token: F.tokens.A })).json.error, "plan_required");
  assert.equal(await db.productStoreCategory.count({ where: { categoryId: { in: [F.cani.id, F.caniMari.id] } } }), 2, "asocierile rămân");

  // public: aspect standard (fără categorii, filtrul ignorat)
  assert.deepEqual((await http("GET", `/api/public/store/${F.sA1.slug}/store-categories`)).json.items, []);
  assert.equal((await storeProducts(F.sA1.slug, "?category=cani")).length, 2);

  // builder: meniul salvat rămâne; nu se poate schimba; restul ciornei se poate salva
  const detail = await http("GET", `/api/vendors/me/store-builder/${F.sA1.id}`, { token: F.tokens.A });
  assert.equal(detail.json.access.canCustomizeMenu, false);
  assert.equal(detail.json.site.config.navigation.at(-1).children[0].target.ref, F.caniMari.id);
  const rev = detail.json.site.draftRevision;
  const cfg = detail.json.site.config;
  assert.equal(
    (await http("PUT", `/api/vendors/me/store-builder/${F.sA1.id}/draft`, { token: F.tokens.A, body: { revision: rev, config: { ...cfg, navigation: site.config.navigation } } })).json.error,
    "menu_plan_required"
  );
  const footer = await http("PUT", `/api/vendors/me/store-builder/${F.sA1.id}/draft`, {
    token: F.tokens.A,
    body: { revision: rev, config: { ...cfg, footer: { text: "Basic" } } },
  });
  assert.equal(footer.status, 200, footer.text);
  // publicarea: nepermisă pe Basic (meniul personalizat nu ajunge public)
  assert.equal((await http("POST", `/api/vendors/me/store-builder/${F.sA1.id}/publish`, { token: F.tokens.A, body: { revision: rev + 1 } })).json.error, "plan_required");

  // ---- reactivare Pro: configurația redevine disponibilă, fără Admin
  await setPlan(F.vA, "pro");
  assert.equal((await cats(F.sA1.id)).json.canManage, true);
  assert.equal((await http("GET", `/api/public/store/${F.sA1.slug}/store-categories`)).json.items.length, 1);
  assert.deepEqual(
    (await storeProducts(F.sA1.slug, "?category=cani-mari")).map((p) => p.id),
    [F.pA1b.id]
  );
  const back = await http("GET", `/api/vendors/me/store-builder/${F.sA1.id}`, { token: F.tokens.A });
  assert.equal(back.json.access.canCustomizeMenu, true);
  assert.equal(back.json.site.config.navigation.length, menu.length, "meniul personalizat e intact");
  const edit = await http("PUT", `/api/vendors/me/store-builder/${F.sA1.id}/draft`, {
    token: F.tokens.A,
    body: { revision: back.json.site.draftRevision, config: { ...back.json.site.config, navigation: site.config.navigation } },
  });
  assert.equal(edit.status, 200, "meniul se poate modifica din nou");
});

test("descriere + imagine (R2 propriu), redenumire fără adresă nouă, categorie ascunsă fără efect asupra produselor", { skip }, async () => {
  const patch = (id, body, token = F.tokens.A) => http("PATCH", `/api/vendors/me/store-categories/stores/${F.sA1.id}/${id}`, { token, body });
  const own = `https://cdn.test.invalid/products/${F.uA.id}/categorie.jpg`;

  // imaginea: doar fișierul încărcat de furnizor; adresele externe / ale altui utilizator sunt refuzate
  assert.equal((await patch(F.cani.id, { imageUrl: "https://evil.example/x.jpg" })).json.error, "invalid_image");
  assert.equal((await patch(F.cani.id, { imageUrl: `https://cdn.test.invalid/products/${F.uB.id}/x.jpg` })).json.error, "invalid_image");
  const saved = await patch(F.cani.id, { description: "Căni pictate manual, rezistente la mașina de spălat vase.", imageUrl: own });
  assert.equal(saved.status, 200, saved.text);
  const row = await db.storeCategory.findUnique({ where: { id: F.cani.id } });
  assert.equal(row.imageUrl, own);
  assert.match(row.description, /pictate manual/);

  // publicul vede descrierea și imaginea categoriei
  const pub = await http("GET", `/api/public/store/${F.sA1.slug}/store-categories`);
  const pubCani = pub.json.items.find((c) => c.id === F.cani.id);
  assert.equal(pubCani.imageUrl, own);
  assert.match(pubCani.description, /pictate manual/);

  // redenumirea păstrează adresa: linkul vechi ?category=cani funcționează în continuare
  const before = row.slug;
  assert.equal((await patch(F.cani.id, { name: "Căni pictate de mână" })).status, 200);
  const renamed = await db.storeCategory.findUnique({ where: { id: F.cani.id } });
  assert.equal(renamed.name, "Căni pictate de mână");
  assert.equal(renamed.slug, before);
  assert.ok((await storeProducts(F.sA1.slug, `?category=${before}`)).length > 0);

  // ascunsă: dispare public (și din filtru), dar produsele rămân active și în lista completă
  const all = (await storeProducts(F.sA1.slug)).map((p) => p.id).sort();
  assert.equal((await patch(F.cani.id, { isVisible: false })).status, 200);
  assert.equal((await http("GET", `/api/public/store/${F.sA1.slug}/store-categories`)).json.items.some((c) => c.id === F.cani.id), false);
  assert.deepEqual(await storeProducts(F.sA1.slug, `?category=${before}`), []);
  assert.deepEqual((await storeProducts(F.sA1.slug)).map((p) => p.id).sort(), all);
  const products = await db.product.findMany({ where: { id: { in: [F.pA1.id, F.pA1b.id] } } });
  assert.ok(products.every((p) => p.isActive && !p.isHidden && p.moderationStatus === "APPROVED"));
  assert.equal(await db.productStoreCategory.count({ where: { categoryId: F.cani.id } }) > 0, true, "legăturile rămân");
  assert.equal((await patch(F.cani.id, { isVisible: true })).status, 200);
  assert.ok((await storeProducts(F.sA1.slug, `?category=${before}`)).length > 0, "la reafișare revine");
});

test("ștergerea categoriilor nu șterge produse; cu subcategorii => 409", { skip }, async () => {
  const del = (id) => http("DELETE", `/api/vendors/me/store-categories/stores/${F.sA1.id}/${id}`, { token: F.tokens.A });
  // meniul trimite la categoriile care vor fi șterse
  const start = await http("GET", `/api/vendors/me/store-builder/${F.sA1.id}`, { token: F.tokens.A });
  const withCats = [
    ...start.json.site.config.navigation.filter((i) => i.target?.type !== "storeCategory"),
    { label: "Căni", target: { type: "storeCategory", ref: F.cani.id }, children: [{ label: "Mari", target: { type: "storeCategory", ref: F.caniMari.id } }] },
  ];
  const menuSaved = await http("PUT", `/api/vendors/me/store-builder/${F.sA1.id}/draft`, {
    token: F.tokens.A,
    body: { revision: start.json.site.draftRevision, config: { ...start.json.site.config, navigation: withCats } },
  });
  assert.equal(menuSaved.status, 200, menuSaved.text);
  assert.equal((await del(F.cani.id)).status, 409);
  assert.equal((await del(F.caniMari.id)).status, 200);
  assert.equal((await del(F.cani.id)).status, 200);
  assert.equal(await db.storeCategory.count({ where: { serviceId: F.sA1.id } }), 0);
  assert.equal(await db.productStoreCategory.count({ where: { productId: { in: [F.pA1.id, F.pA1b.id] } } }), 0);
  const products = await db.product.findMany({ where: { id: { in: [F.pA1.id, F.pA1b.id] } } });
  assert.equal(products.length, 2, "produsele există");
  assert.ok(products.every((p) => p.category === "decoratiuni_casa" && p.isActive), "categoria Artfest și starea neatinse");

  // meniul salvat care trimitea la categoriile șterse: ciorna se poate salva în continuare (fără blocaj),
  // iar elementele spre categorii inexistente nu se mai servesc public (publicNavigation)
  const detail = await http("GET", `/api/vendors/me/store-builder/${F.sA1.id}`, { token: F.tokens.A });
  assert.equal(detail.status, 200, detail.text);
  const cfg = detail.json.site.config;
  assert.ok(cfg.navigation.some((i) => i.target?.type === "storeCategory"), "configurația salvată rămâne neatinsă");
  const resave = await http("PUT", `/api/vendors/me/store-builder/${F.sA1.id}/draft`, {
    token: F.tokens.A,
    body: { revision: detail.json.site.draftRevision, config: { ...cfg, footer: { ...cfg.footer, text: "Salvat după ștergere" } } },
  });
  assert.equal(resave.status, 200, resave.text);
  const builder = await import("../storeBuilder/independentStoreService.js");
  const served = builder.publicNavigation(cfg, true, new Set());
  assert.equal(served.some((i) => i.target?.type === "storeCategory" || i.children?.some((c) => c.target?.type === "storeCategory")), false);
});

test("Admin: corectează categoriile magazinului și ale produsului, indiferent de plan", { skip }, async () => {
  await setPlan(F.vA, "basic");
  const created = await http("POST", `/api/admin/store-categories/stores/${F.sA1.id}`, { token: F.tokens.admin, body: { name: "Corectură" } });
  assert.equal(created.status, 201, created.text);
  const put = await http("PUT", `/api/admin/products/${F.pA1.id}/store-categories`, { token: F.tokens.admin, body: { storeCategoryIds: [created.json.item.id] } });
  assert.equal(put.status, 200, put.text);
  assert.equal((await http("POST", `/api/admin/store-categories/stores/${F.sA1.id}`, { token: F.tokens.A, body: { name: "x" } })).status, 403, "vânzătorul nu folosește rutele Admin");
  await setPlan(F.vA, "pro");
});

test("INDEPENDENT_ONLY: previzualizare privată cu produse și categorii; nimic în marketplace", { skip }, async () => {
  const cat = await createCat(F.sB.id, { name: "Servicii" }, F.tokens.B);
  assert.equal(cat.status, 201, cat.text);
  assert.equal((await cats(F.sB.id, F.tokens.B)).json.marketplaceStatus, "INDEPENDENT_ONLY");
  await setProductCats(F.pB.id, [cat.json.item.id], F.tokens.B);
  await http("POST", `/api/vendors/me/store-builder/${F.sB.id}`, { token: F.tokens.B, body: { templateKey: "elegant" } });

  const preview = await http("GET", `/api/vendors/me/store-builder/${F.sB.id}/preview`, { token: F.tokens.B });
  assert.equal(preview.status, 200, preview.text);
  assert.deepEqual(preview.json.products.map((p) => p.id), [F.pB.id]);
  assert.equal(preview.json.storeCategories[0].name, "Servicii");
  const filtered = await http("GET", `/api/vendors/me/store-builder/${F.sB.id}/preview?category=${cat.json.item.id}`, { token: F.tokens.B });
  assert.deepEqual(filtered.json.products.map((p) => p.id), [F.pB.id]);

  // conformitatea rămâne: un produs ascuns nu apare nici în previzualizare
  await db.product.update({ where: { id: F.pB.id }, data: { isHidden: true } });
  assert.deepEqual((await http("GET", `/api/vendors/me/store-builder/${F.sB.id}/preview`, { token: F.tokens.B })).json.products, []);
  await db.product.update({ where: { id: F.pB.id }, data: { isHidden: false } });

  // alt furnizor / fără autentificare => nimic
  assert.equal((await http("GET", `/api/vendors/me/store-builder/${F.sB.id}/preview`, { token: F.tokens.A })).status, 404);
  assert.equal((await http("GET", `/api/vendors/me/store-builder/${F.sB.id}/preview`)).status, 401);

  // marketplace: magazinul, categoriile și produsul nu sunt expuse public
  const store = await http("GET", `/api/public/store/${F.sB.slug}/products`);
  assert.ok(!store.text.includes(F.pB.id), `produsul independent apare public: ${store.status}`);
  assert.equal((await http("GET", `/api/public/store/${F.sB.slug}/store-categories`)).status, 404);
  const search = await http("GET", `/api/public/products?q=${WORD}`);
  assert.ok(search.status < 500, search.text.slice(0, 200));
  assert.ok(!search.text.includes(F.pB.id), "produsul independent apare în căutare");
  const product = await http("GET", `/api/public/products/${F.pB.id}`);
  assert.ok(product.status === 404 || !product.text.includes(F.pB.title), "pagina produsului independent e publică");
});
