// Separarea marketplace / magazine independente pe PostgreSQL REAL, prin rutele HTTP reale.
// Trei scenarii: (A) furnizor handmade cu magazin eligibil; (B) furnizor „alt domeniu” cu magazin exclusiv
// independent; (C) furnizor Business cu magazine mixte (unul eligibil, unul independent).
// Zero rețea (fetch blocat), mailer înlocuit (orice trimitere reală aruncă).
//
// OPT-IN: rulează doar cu MARKETPLACE_PG_URL (sau DOMAINS_PG_URL) spre o bază LOCALĂ de test
// (127.0.0.1 / localhost, numele conține „test”), cu schema completă + migrația
// 20261213120000_marketplace_eligibility aplicate. Altfel testele se sar.
//
//   MARKETPLACE_PG_URL=postgresql://postgres@127.0.0.1:55443/domains_test \
//   [MARKETPLACE_PRISMA_CLIENT=<director client generat cu schema nouă>] \
//   node --experimental-test-module-mocks --test --test-concurrency=1 src/services/marketplace/marketplaceSeparation.pg.test.js

import { test, mock, before, after } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import crypto from "node:crypto";

const URL_ = process.env.MARKETPLACE_PG_URL || process.env.DOMAINS_PG_URL || "";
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
  JWT_SECRET: "marketplace-separation-test-secret",
  PRODUCT_AI_MODERATION: "off", // re-verificarea rămâne la Admin (fără apel AI)
});
for (const key of ["RESEND_API_KEY", "OPENAI_API_KEY", "STRIPE_SECRET_KEY"]) delete process.env[key];

const skip = safe ? false : "MARKETPLACE_PG_URL lipsește sau nu e o bază locală de test";
const RUN = crypto.randomBytes(4).toString("hex");
const WORD = `zmk${RUN}`; // cuvânt unic în titluri, pentru căutare

let db;
let server;
let baseUrl;
let V; // lib/marketplaceVisibility.js
let E; // services/marketplace/marketplaceEligibility.js
let jwt;
const F = {}; // fixture

const sign = (sub, role) => jwt.sign({ sub, role }, process.env.JWT_SECRET, { expiresIn: "1h" });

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

let fetchReal;

before(async () => {
  if (skip) return;
  fetchReal = globalThis.fetch;
  // rețea externă blocată; doar serverul local de test e permis
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith(baseUrl || "\0")) return fetchReal(url, init);
    throw new Error(`rețea blocată în test: ${url}`);
  };

  const clientPath = process.env.MARKETPLACE_PRISMA_CLIENT || process.env.DOMAINS_PRISMA_CLIENT;
  const { PrismaClient } = clientPath ? await import(pathToFileURL(`${clientPath}/index.js`).href) : await import("@prisma/client");
  db = new PrismaClient({ datasources: { db: { url: URL_ } } });

  const dbUrl = new URL("../../db.js", import.meta.url).href;
  mock.module(dbUrl, { namedExports: { prisma: db } });
  const mailerUrl = new URL("../../lib/mailer.js", import.meta.url).href;
  const realMailer = await import(mailerUrl);
  mock.module(mailerUrl, {
    namedExports: Object.fromEntries(
      Object.keys(realMailer).map((k) => [k, typeof realMailer[k] === "function" ? () => Promise.reject(new Error(`mailer real apelat: ${k}`)) : realMailer[k]])
    ),
  });

  V = await import("../../lib/marketplaceVisibility.js");
  V.setMarketplaceFieldsSupportedForTests(true); // clientul de test cunoaște câmpurile noi
  E = await import("./marketplaceEligibility.js");
  jwt = (await import("jsonwebtoken")).default;

  await seed();

  const express = (await import("express")).default;
  const app = express();
  app.use(express.json());
  const r = (p) => import(`../../routes/${p}`).then((m) => m.default);
  const collections = await import("../../routes/vendorCollectionsRoutes.js");
  app.use("/api/public/campaigns", await r("publicCampaignRoutes.js"));
  app.use("/api/public/vendor-referral", await r("publicVendorReferralRoutes.js"));
  app.use("/api/public/vendor-collections", collections.vendorCollectionsPublicRouter);
  app.use("/api", await r("metaCatalogFeedRoutes.js"));
  app.use("/", await r("sitemap.js"));
  app.use("/", await r("googleShoppingFeed.js"));
  app.use("/api/public/customization-quantity", await r("customizationQuantityRoutes.js"));
  app.use("/api/public", await r("publicProductRoutes.js"));
  app.use("/api", await r("reviewsProductRoutes.js"));
  app.use("/api", await r("reviewsStoreRoutes.js"));
  app.use("/api/public", await r("publicStoreRoutes.js"));
  app.use("/api/stores", await r("storeFollowRoutes.js"));
  app.use("/api", await r("commentProductRoutes.js"));
  app.use("/api/user/orders", await r("userOrdersRoutes.js"));
  app.use("/api", await r("chekoutRoutes.js"));
  app.use("/api", await r("cartRoutes.js"));
  app.use("/api/admin", await r("adminMarketplaceRoutes.js"));
  app.use("/api", await r("vendorProductRoutes.js")); // crearea produsului: categoria obligatorie după status
  app.use("/api/admin", await r("adminProductEditRoutes.js")); // editarea din Admin: aceeași regulă
  app.use("/share", await r("shareRoutes.js"));
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (skip) return;
  await cleanup().catch((e) => console.error("cleanup", e?.message));
  server?.close();
  V?.setMarketplaceFieldsSupportedForTests(null);
  await db?.$disconnect();
});

/* ---------------- date de test ---------------- */

async function mkUser(role, tag) {
  return db.user.create({ data: { email: `${tag}-${RUN}@mk-test.invalid`, role, status: "ACTIVE" } });
}

async function mkStore({ vendor, tag, marketplaceStatus = "ELIGIBLE" }) {
  const service = await db.vendorService.create({
    data: { vendorId: vendor.id, typeId: F.type.id, status: "ACTIVE", isActive: true, marketplaceStatus, title: `Magazin ${tag}` },
  });
  await db.serviceProfile.create({
    data: { serviceId: service.id, displayName: `Magazin ${tag} ${WORD}`, slug: `mk-${tag}-${RUN}`, logoUrl: "https://cdn.test.invalid/logo.png" },
  });
  return service;
}

async function mkProduct({ service, tag }) {
  return db.product.create({
    data: {
      serviceId: service.id,
      title: `Produs ${tag} ${WORD}`,
      description: `Descriere produs ${tag} ${WORD}`,
      priceCents: 12345,
      currency: "RON",
      images: [`https://cdn.test.invalid/${tag}.jpg`],
      category: "decoratiuni_casa",
      isActive: true,
      isHidden: false,
      moderationStatus: "APPROVED",
      availability: "READY",
      readyQty: 5,
    },
  });
}

async function seed() {
  F.type = (await db.serviceType.findUnique({ where: { code: "products" } })) || (await db.serviceType.create({ data: { code: "products", name: "Magazin / Produse" } }));
  F.admin = await mkUser("ADMIN", "admin");
  F.client = await mkUser("USER", "client");

  // A: handmade, magazin eligibil
  F.uA = await mkUser("VENDOR", "va");
  F.vA = await db.vendor.create({ data: { userId: F.uA.id, displayName: `Vendor A ${RUN}`, isActive: true } });
  F.sA = await mkStore({ vendor: F.vA, tag: "a" });
  F.pA = await mkProduct({ service: F.sA, tag: "a" });

  // B: alt domeniu, exclusiv independent
  F.uB = await mkUser("VENDOR", "vb");
  F.vB = await db.vendor.create({ data: { userId: F.uB.id, displayName: `Vendor B ${RUN}`, isActive: true, activityDomain: "OTHER" } });
  F.sB = await mkStore({ vendor: F.vB, tag: "b", marketplaceStatus: "INDEPENDENT_ONLY" });
  F.pB = await mkProduct({ service: F.sB, tag: "b" });

  // C: Business, magazine mixte
  F.uC = await mkUser("VENDOR", "vc");
  F.vC = await db.vendor.create({ data: { userId: F.uC.id, displayName: `Vendor C ${RUN}`, isActive: true } });
  F.sC1 = await mkStore({ vendor: F.vC, tag: "c1" });
  F.pC1 = await mkProduct({ service: F.sC1, tag: "c1" });
  F.sC2 = await mkStore({ vendor: F.vC, tag: "c2", marketplaceStatus: "INDEPENDENT_ONLY" });
  F.pC2 = await mkProduct({ service: F.sC2, tag: "c2" });

  // comandă + factură istorice pentru produsul din magazinul C2 (plasate cât magazinul era eligibil)
  F.order = await db.order.create({
    data: {
      userId: F.client.id,
      orderNumber: `MK-${RUN}`,
      paymentMethod: "COD",
      subtotal: "123.45",
      shippingTotal: "0",
      total: "123.45",
      shippingAddress: { name: "Client Test", city: "București" },
    },
  });
  F.shipment = await db.shipment.create({ data: { orderId: F.order.id, vendorId: F.vC.id } });
  F.shipmentItem = await db.shipmentItem.create({ data: { shipmentId: F.shipment.id, productId: F.pC2.id, title: F.pC2.title, qty: 1, price: "123.45" } });
  F.invoice = await db.invoice.create({
    data: {
      direction: "VENDOR_TO_CLIENT",
      number: `MKT-${RUN}`,
      issueDate: new Date("2026-12-01T10:00:00Z"),
      totalNet: "100",
      totalVat: "23.45",
      totalGross: "123.45",
      vendorId: F.vC.id,
      orderId: F.order.id,
    },
  });

  F.tokens = {
    admin: sign(F.admin.id, "ADMIN"),
    client: sign(F.client.id, "USER"),
    vendorA: sign(F.uA.id, "VENDOR"),
    vendorB: sign(F.uB.id, "VENDOR"),
    vendorC: sign(F.uC.id, "VENDOR"),
  };
}

async function cleanup() {
  const vendorIds = [F.vA?.id, F.vB?.id, F.vC?.id].filter(Boolean);
  const userIds = [F.admin, F.client, F.uA, F.uB, F.uC].filter(Boolean).map((u) => u.id);
  if (F.invoice) await db.invoice.deleteMany({ where: { id: F.invoice.id } });
  if (F.order) {
    await db.shipmentItem.deleteMany({ where: { shipment: { orderId: F.order.id } } });
    await db.shipment.deleteMany({ where: { orderId: F.order.id } });
    await db.order.deleteMany({ where: { id: F.order.id } });
  }
  await db.cartItem.deleteMany({ where: { userId: { in: userIds } } });
  await db.serviceFollow.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
  await db.product.deleteMany({ where: { service: { vendorId: { in: vendorIds } } } });
  await db.marketplaceEligibilityEvent.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.vendor.deleteMany({ where: { id: { in: vendorIds } } });
  await db.user.deleteMany({ where: { id: { in: userIds } } });
}

/* ---------------- verificări ---------------- */

const has = (res, product) => res.text.includes(product.id);
const VISIBLE = () => [F.pA, F.pC1];
const HIDDEN = () => [F.pB, F.pC2];

function assertChannel(res, label) {
  assert.ok(res.status < 500, `${label}: status ${res.status} ${res.text.slice(0, 200)}`);
  for (const p of HIDDEN()) assert.equal(has(res, p), false, `${label}: produsul independent ${p.title} apare`);
}

test("liste publice: produsele eligibile apar, cele exclusiv independente nu", { skip }, async () => {
  const list = await http("GET", `/api/public/products?q=${WORD}&limit=50`);
  assert.equal(list.status, 200, list.text.slice(0, 300));
  for (const p of VISIBLE()) assert.ok(has(list, p), `lipsește ${p.title} din /products (control pozitiv)`);
  assertChannel(list, "/products");

  const ids = [F.pA, F.pB, F.pC1, F.pC2].map((p) => p.id).join(",");
  const cards = await http("GET", `/api/public/product-cards?ids=${ids}`);
  assertChannel(cards, "/product-cards");
  const byIds = await http("GET", `/api/public/products?ids=${ids}`);
  assertChannel(byIds, "/products?ids");

  for (const path of [`/api/public/products/suggest?q=${WORD}`, "/api/public/products/recommended", "/api/public/products/feed?limit=60"]) {
    assertChannel(await http("GET", path), path);
  }
});

test("acces direct: pagina produsului și a magazinului independent nu există în marketplace", { skip }, async () => {
  assert.equal((await http("GET", `/api/public/products/${F.pA.id}`)).status, 200);
  assert.equal((await http("GET", `/api/public/products/${F.pC1.id}`)).status, 200);
  assert.equal((await http("GET", `/api/public/products/${F.pB.id}`)).status, 404);
  assert.equal((await http("GET", `/api/public/products/${F.pC2.id}`)).status, 404);

  assert.equal((await http("GET", `/api/public/store/mk-a-${RUN}/initial`)).status, 200);
  assert.equal((await http("GET", `/api/public/store/mk-b-${RUN}/initial`)).status, 404);
  assert.equal((await http("GET", `/api/public/store/mk-c2-${RUN}/initial`)).status, 404);

  const storeB = await http("GET", `/api/public/store/mk-b-${RUN}`);
  assert.ok(storeB.status === 404 || storeB.json?.isActive === false, `magazin B: ${storeB.status} ${storeB.text.slice(0, 200)}`);
  const productsB = await http("GET", `/api/public/store/mk-b-${RUN}/products`);
  assertChannel(productsB, "store B products");
  const productsC1 = await http("GET", `/api/public/store/mk-c1-${RUN}/products`);
  assert.ok(has(productsC1, F.pC1), "magazinul eligibil al furnizorului mixt își arată produsele");
  assertChannel(productsC1, "store C1 products");

  const stores = await http("GET", `/api/public/stores?q=${WORD}&limit=50`);
  assert.ok(stores.text.includes(`mk-a-${RUN}`) && stores.text.includes(`mk-c1-${RUN}`), "magazinele eligibile apar (control pozitiv)");
  assert.equal(stores.text.includes(`mk-b-${RUN}`), false);
  assert.equal(stores.text.includes(`mk-c2-${RUN}`), false);

  const share = await http("GET", `/share/mk-b-${RUN}`);
  assert.equal(share.text.includes(F.pB.title), false);
});

test("feeduri și sitemap: fără produse / magazine independente", { skip }, async () => {
  const sitemap = await http("GET", "/sitemap.xml");
  assert.equal(sitemap.status, 200);
  assert.ok(sitemap.text.includes(F.pA.id) || sitemap.text.includes(`mk-a-${RUN}`), "sitemap: control pozitiv");
  assertChannel(sitemap, "sitemap");
  assert.equal(sitemap.text.includes(`mk-b-${RUN}`), false);
  assert.equal(sitemap.text.includes(`mk-c2-${RUN}`), false);

  const google = await http("GET", "/google-shopping-feed.xml");
  assert.ok(has(google, F.pA), "google feed: control pozitiv");
  assertChannel(google, "google feed");
  const meta = await http("GET", "/api/meta-product-feed.csv");
  assert.ok(has(meta, F.pA), "meta feed: control pozitiv");
  assertChannel(meta, "meta feed");
});

test("colecții publice, recenzii, comentarii, urmăritori: magazinul independent nu e expus", { skip }, async () => {
  const colB = await http("GET", `/api/public/vendor-collections/store/mk-b-${RUN}`);
  assertChannel(colB, "colecții magazin B");

  for (const p of HIDDEN()) {
    assert.equal((await http("GET", `/api/public/product/${p.id}/reviews`)).status, 404);
    assert.equal((await http("GET", `/api/public/product/${p.id}/reviews/average`)).status, 404);
    assert.equal((await http("GET", `/api/public/product/${p.id}/comments`)).status, 404);
  }
  assert.equal((await http("GET", `/api/public/product/${F.pA.id}/reviews`)).status, 200);
  assert.equal((await http("GET", `/api/public/product/${F.pA.id}/comments`)).status, 200);

  assert.equal((await http("GET", `/api/store-reviews?serviceId=${F.sB.id}`)).status, 404);
  assert.equal((await http("GET", `/api/store-reviews?serviceId=${F.sA.id}`)).status, 200);
  assert.equal((await http("GET", `/api/stores/${F.sC2.id}/followers-count`)).status, 404);
  assert.equal((await http("GET", `/api/stores/${F.sC1.id}/followers-count`)).status, 200);
  assert.equal((await http("POST", `/api/stores/${F.sB.id}/follow`, { token: F.tokens.client })).status, 404);
});

test("coș și checkout marketplace: produsele independente nu se pot cumpăra", { skip }, async () => {
  const addB = await http("POST", "/api/cart/add", { token: F.tokens.client, body: { productId: F.pB.id, qty: 1 } });
  assert.equal(addB.status, 404, addB.text.slice(0, 200));
  const addC2 = await http("POST", "/api/cart/add", { token: F.tokens.client, body: { productId: F.pC2.id, qty: 1 } });
  assert.equal(addC2.status, 404);
  const addA = await http("POST", "/api/cart/add", { token: F.tokens.client, body: { productId: F.pA.id, qty: 1 } });
  assert.ok(addA.status < 300, `coș eligibil: ${addA.status} ${addA.text.slice(0, 200)}`);

  const guest = await http("POST", "/api/checkout/guest/quote", { body: { items: [{ productId: F.pA.id, qty: 1 }, { productId: F.pC2.id, qty: 1 }] } });
  assert.equal(guest.status, 409);
  assert.equal(guest.json?.error, "product_not_in_marketplace");
  assert.deepEqual(guest.json?.productIds, [F.pC2.id]);

  const guestOk = await http("POST", "/api/checkout/guest/quote", { body: { items: [{ productId: F.pA.id, qty: 1 }] } });
  assert.notEqual(guestOk.json?.error, "product_not_in_marketplace");

  // produs ajuns în coș înainte de schimbarea statusului -> plasarea e oprită de guard
  await db.cartItem.create({ data: { userId: F.client.id, productId: F.pC2.id, qty: 1 } });
  const place = await http("POST", "/api/checkout/place", { token: F.tokens.client, body: {} });
  assert.equal(place.status, 409);
  assert.equal(place.json?.error, "product_not_in_marketplace");
  await db.cartItem.deleteMany({ where: { userId: F.client.id, productId: F.pC2.id } });
});

test("Admin: doar ADMIN schimbă statusul, cu motiv obligatoriu, istoric și efect imediat", { skip }, async () => {
  const path = `/api/admin/marketplace/stores/${F.sC1.id}/status`;
  assert.equal((await http("POST", path, { token: F.tokens.vendorC, body: { status: "INDEPENDENT_ONLY", reason: "vânzătorul încearcă singur" } })).status, 403);
  assert.equal((await http("POST", path, { body: { status: "INDEPENDENT_ONLY", reason: "fără autentificare deloc" } })).status, 401);
  assert.equal((await http("GET", "/api/admin/marketplace/stores", { token: F.tokens.vendorB })).status, 403);

  const short = await http("POST", path, { token: F.tokens.admin, body: { status: "INDEPENDENT_ONLY", reason: "scurt" } });
  assert.equal(short.status, 400);
  assert.equal(short.json?.error, "reason_required");

  // vizibil înainte (în cache-ul listei publice)
  assert.ok(has(await http("GET", `/api/public/products?q=${WORD}&limit=50`), F.pC1));

  const ok = await http("POST", path, { token: F.tokens.admin, body: { status: "INDEPENDENT_ONLY", reason: "Produse de serie, vândute doar pe domeniul propriu." } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.result.toStatus, "INDEPENDENT_ONLY");
  // efect imediat (cache-ul public golit), furnizorul mixt nu e blocat: magazinul A și restul rămân
  const after = await http("GET", `/api/public/products?q=${WORD}&limit=50`);
  assert.equal(has(after, F.pC1), false);
  assert.ok(has(after, F.pA));

  const same = await http("POST", path, { token: F.tokens.admin, body: { status: "INDEPENDENT_ONLY", reason: "aceeași valoare din nou" } });
  assert.equal(same.status, 409);

  const events = await http("GET", `/api/admin/marketplace/stores/${F.sC1.id}/events`, { token: F.tokens.admin });
  assert.equal(events.status, 200);
  const ev = events.json.items.find((e) => e.action === "store_status_change");
  assert.equal(ev.fromValue, "ELIGIBLE");
  assert.equal(ev.toValue, "INDEPENDENT_ONLY");
  assert.equal(ev.actorUserId, F.admin.id);
  assert.match(ev.reason, /Produse de serie/);

  const listMixed = await http("GET", `/api/admin/marketplace/stores?mixed=yes&q=${RUN}`, { token: F.tokens.admin });
  assert.equal(listMixed.status, 200);
});

test("intrarea în marketplace re-verifică produsele moderate după politica independentă", { skip }, async () => {
  // C1 e acum independent; un produs nou aprobat după politica independentă
  const pNew = await db.product.create({
    data: {
      serviceId: F.sC1.id,
      title: `Produs nou ${WORD}`,
      priceCents: 5000,
      images: ["https://cdn.test.invalid/new.jpg"],
      isActive: true,
      isHidden: false,
      moderationStatus: "APPROVED",
      aiModeration: { version: "product-moderation-v1", policy: "independent", decision: "AUTO_APPROVE" },
    },
  });
  // produsul vechi (moderat explicit după regulile marketplace) nu se atinge
  await db.product.update({ where: { id: F.pC1.id }, data: { aiModeration: { version: "product-moderation-v1", policy: "marketplace", decision: "AUTO_APPROVE" } } });

  const res = await http("POST", `/api/admin/marketplace/stores/${F.sC1.id}/status`, { token: F.tokens.admin, body: { status: "ELIGIBLE", reason: "Magazinul a fost reevaluat, produse handmade." } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.result.productsRechecked, 1);

  const fresh = await db.product.findUnique({ where: { id: pNew.id } });
  assert.equal(fresh.moderationStatus, "PENDING");
  assert.equal(fresh.aiModeration.marketplaceRecheck.previousPolicy, "independent");
  assert.equal((await db.product.findUnique({ where: { id: F.pC1.id } })).moderationStatus, "APPROVED");

  // PENDING => nu e vizibil până la aprobare
  const list = await http("GET", `/api/public/products?q=${WORD}&limit=50`);
  assert.equal(has(list, pNew), false);
  assert.ok(has(list, F.pC1));
});

test("comenzile și facturile istorice rămân neschimbate și accesibile după schimbarea eligibilității", { skip }, async () => {
  const snapshot = async () =>
    JSON.stringify({
      order: await db.order.findUnique({ where: { id: F.order.id } }),
      shipment: await db.shipment.findUnique({ where: { id: F.shipment.id } }),
      item: await db.shipmentItem.findUnique({ where: { id: F.shipmentItem.id } }),
      invoice: await db.invoice.findUnique({ where: { id: F.invoice.id } }),
      // prețul și stocul produsului nu se ating (moderarea e verificată separat, mai jos)
      product: await db.product.findUnique({ where: { id: F.pC2.id }, select: { priceCents: true, readyQty: true } }),
    });
  const beforeChange = await snapshot();
  // C2 a fost deja independent la plasare? Nu: simulăm trecerea eligibil -> independent după comandă
  await E.changeStoreMarketplaceStatus({ db, serviceId: F.sC2.id, toStatus: "ELIGIBLE", reason: "Test: comanda plasată când era eligibil.", actor: { userId: F.admin.id, role: "ADMIN" } });
  await E.changeStoreMarketplaceStatus({ db, serviceId: F.sC2.id, toStatus: "INDEPENDENT_ONLY", reason: "Test: trecere la independent după comandă.", actor: { userId: F.admin.id, role: "ADMIN" } });
  const afterChange = await snapshot();
  assert.equal(afterChange, beforeChange);
  // intrarea temporară în marketplace a trimis produsul (creat cât magazinul era independent) la re-verificare
  assert.equal((await db.product.findUnique({ where: { id: F.pC2.id } })).moderationStatus, "PENDING");

  const mine = await http("GET", `/api/user/orders/${F.order.id}`, { token: F.tokens.client });
  assert.ok(mine.status < 400, `comanda istorică: ${mine.status} ${mine.text.slice(0, 200)}`);
  assert.ok(mine.text.includes(F.pC2.title), "comanda istorică își păstrează produsul");
});

test("magazin nou: implicit eligibil; furnizor „alt domeniu” -> exclusiv independent; vânzătorul nu poate reveni singur", { skip }, async () => {
  assert.deepEqual(await E.newStoreMarketplaceData(db, F.vA.id), {});
  assert.deepEqual(await E.newStoreMarketplaceData(db, F.vB.id), { marketplaceStatus: "INDEPENDENT_ONLY" });

  // declarația din onboarding poate doar restrânge
  assert.deepEqual(await E.applyDeclaredActivityDomain(db, F.vB.id, "handmade_events"), { changed: false });
  assert.equal((await db.vendor.findUnique({ where: { id: F.vB.id } })).activityDomain, "OTHER");
  assert.deepEqual(await E.applyDeclaredActivityDomain(db, F.vA.id, "other"), { changed: true });
  assert.equal((await db.vendor.findUnique({ where: { id: F.vA.id } })).activityDomain, "OTHER");
  // magazinul existent al lui A nu se schimbă retroactiv
  assert.equal((await db.vendorService.findUnique({ where: { id: F.sA.id } })).marketplaceStatus, "ELIGIBLE");

  await assert.rejects(
    E.changeStoreMarketplaceStatus({ db, serviceId: F.sB.id, toStatus: "ELIGIBLE", reason: "vânzătorul își schimbă singur statusul", actor: { userId: F.uB.id, role: "VENDOR" } }),
    (e) => e.status === 403
  );
  await assert.rejects(
    E.changeVendorActivityDomain({ db, vendorId: F.vA.id, toDomain: "HANDMADE_EVENTS", reason: "vânzătorul revine singur", actor: { userId: F.uA.id, role: "VENDOR" } }),
    (e) => e.status === 403
  );
  const back = await E.changeVendorActivityDomain({ db, vendorId: F.vA.id, toDomain: "HANDMADE_EVENTS", reason: "Admin confirmă domeniul handmade.", actor: { userId: F.admin.id, role: "ADMIN" } });
  assert.equal(back.toDomain, "HANDMADE_EVENTS");

  // regula aprobată (magazine din alte domenii): la schimbarea domeniului contului, magazinele existente fără
  // domeniu propriu PĂSTREAZĂ domeniul de dinainte -> magazinul lui A rămâne „Alt domeniu” și nu poate fi
  // trecut de Admin în marketplace / evaluare până nu e reclasificat explicit, cu motiv
  assert.equal(back.storesKeptOnPreviousDomain, 1);
  assert.equal((await db.vendorService.findUnique({ where: { id: F.sA.id } })).activityDomain, "OTHER");
  await assert.rejects(
    E.changeStoreMarketplaceStatus({ db, serviceId: F.sA.id, toStatus: "PENDING_REVIEW", reason: "Evaluare înainte de reclasificare.", actor: { userId: F.admin.id, role: "ADMIN" } }),
    (e) => e.status === 409 && e.code === "activity_domain_other"
  );
  // reclasificarea explicită de către Admin: magazinul handmade eligibil participă din nou (testele următoare)
  const store = await E.changeStoreActivityDomain({ db, serviceId: F.sA.id, toDomain: "HANDMADE_EVENTS", reason: "Admin confirmă că magazinul vinde produse handmade.", actor: { userId: F.admin.id, role: "ADMIN" } });
  assert.equal(store.effectiveDomain, "HANDMADE_EVENTS");
  assert.equal(store.marketplaceStatus, "ELIGIBLE");
  assert.equal((await db.vendorService.findUnique({ where: { id: F.sA.id } })).marketplaceStatus, "ELIGIBLE");

  // cererea de evaluare (pregătită): doar istoric, fără schimbare de status
  const req = await E.requestMarketplaceReview({ db, serviceId: F.sB.id, vendorUserId: F.uB.id, message: "Vând și produse handmade, vă rog evaluați." });
  assert.equal(req.status, "INDEPENDENT_ONLY");
  assert.equal((await db.vendorService.findUnique({ where: { id: F.sB.id } })).marketplaceStatus, "INDEPENDENT_ONLY");
  await assert.rejects(E.requestMarketplaceReview({ db, serviceId: F.sB.id, vendorUserId: F.uC.id, message: "alt vânzător încearcă" }), (e) => e.status === 404);
});

test("PENDING_REVIEW = ca INDEPENDENT_ONLY până la decizia Admin: căutare, pagină, coș, checkout, sitemap, feed; la revenire reapare", { skip }, async () => {
  const path = `/api/admin/marketplace/stores/${F.sA.id}/status`;
  const set = (status, reason) => http("POST", path, { token: F.tokens.admin, body: { status, reason } });
  const search = () => http("GET", `/api/public/products?q=${WORD}&limit=50`);

  assert.ok(has(await search(), F.pA), "control pozitiv înainte (și în cache-ul listei)");
  const toReview = await set("PENDING_REVIEW", "Evaluare cerută pentru intrarea în marketplace.");
  assert.equal(toReview.status, 200, toReview.text);
  try {
    // efect imediat, fără cache vechi
    assert.equal(has(await search(), F.pA), false, "căutare");
    assert.equal((await http("GET", `/api/public/products/${F.pA.id}`)).status, 404, "pagina produsului");
    assert.equal((await http("GET", `/api/public/store/mk-a-${RUN}/initial`)).status, 404, "pagina magazinului");
    assert.equal((await http("POST", "/api/cart/add", { token: F.tokens.client, body: { productId: F.pA.id, qty: 1 } })).status, 404, "coș");
    const quote = await http("POST", "/api/checkout/guest/quote", { body: { items: [{ productId: F.pA.id, qty: 1 }] } });
    assert.equal(quote.status, 409, "checkout");
    assert.equal(quote.json?.error, "product_not_in_marketplace");
    assert.equal(has(await http("GET", "/sitemap.xml"), F.pA), false, "sitemap");
    assert.equal(has(await http("GET", "/google-shopping-feed.xml"), F.pA), false, "feed Google");
  } finally {
    const back = await set("ELIGIBLE", "Admin aprobă intrarea în marketplace după evaluare.");
    assert.equal(back.status, 200, back.text);
  }
  // produsul moderat după regulile handmade nu intră în re-verificare: reapare imediat
  assert.ok(has(await search(), F.pA), "reapare după aprobare");
  await db.cartItem.deleteMany({ where: { userId: F.client.id, productId: F.pA.id } });
});

test("categoria principală: obligatorie pentru ELIGIBLE și PENDING_REVIEW, opțională doar pentru INDEPENDENT_ONLY (ruta reală de creare)", { skip }, async () => {
  const create = (token, tag) =>
    http("POST", `/api/vendor/store/mk-${tag}-${RUN}/products`, {
      token,
      body: { title: `Fără categorie ${tag} ${WORD}`, price: 50, images: [...(tag === "a" ? F.pA : F.pB).images].slice(0, 1), availability: "READY", readyQty: 1 },
    });

  const eligible = await create(F.tokens.vendorA, "a");
  assert.equal(eligible.status, 400, eligible.text.slice(0, 200));
  assert.equal(eligible.json?.error, "category_required");

  const independent = await create(F.tokens.vendorB, "b");
  // același corp de cerere: trece de verificarea categoriei (se oprește abia la validările ulterioare, ex. GPSR)
  assert.notEqual(independent.json?.error, "category_required", independent.text.slice(0, 200));
  assert.equal(independent.json?.field === "category", false);

  const path = `/api/admin/marketplace/stores/${F.sA.id}/status`;
  const toReview = await http("POST", path, { token: F.tokens.admin, body: { status: "PENDING_REVIEW", reason: "Evaluare cerută pentru intrarea în marketplace." } });
  assert.equal(toReview.status, 200, toReview.text);
  try {
    const review = await create(F.tokens.vendorA, "a");
    assert.equal(review.status, 400);
    assert.equal(review.json?.error, "category_required");
  } finally {
    await http("POST", path, { token: F.tokens.admin, body: { status: "ELIGIBLE", reason: "Admin aprobă intrarea în marketplace după evaluare." } });
  }
});

test("Admin: categoria e opțională doar la INDEPENDENT_ONLY; ELIGIBLE / PENDING_REVIEW o cer; fără scrieri implicite", { skip }, async () => {
  const patch = (product, body) => http("PATCH", `/api/admin/products/${product.id}`, { token: F.tokens.admin, body });
  const categoryOf = async (product) => (await db.product.findUnique({ where: { id: product.id } })).category;

  // magazin exclusiv independent: Adminul poate salva produsul fără categorie marketplace
  const before = await db.product.findUnique({ where: { id: F.pB.id } });
  const cleared = await patch(F.pB, { category: "" });
  assert.equal(cleared.status, 200, cleared.text.slice(0, 300));
  assert.equal(await categoryOf(F.pB), null);
  const after = await db.product.findUnique({ where: { id: F.pB.id } });
  assert.equal(after.moderationStatus, before.moderationStatus, "verificările / moderarea rămân neatinse");
  // o categorie trimisă trebuie să fie tot din catalog
  assert.equal((await patch(F.pB, { category: "categorie-inventata" })).json?.error, "invalid_category");
  // categoria veche a fixture-ului (în afara catalogului) nu mai poate fi pusă înapoi ca „nouă” după golire
  assert.equal((await patch(F.pB, { category: before.category })).json?.error, "invalid_category");
  // restaurarea datelor de test (direct în baza locală de test)
  await db.product.update({ where: { id: F.pB.id }, data: { category: before.category } });

  // magazin eligibil: categoria rămâne obligatorie, produsul nu se schimbă
  const eligible = await patch(F.pA, { category: "" });
  assert.equal(eligible.status, 400);
  assert.equal(eligible.json?.error, "category_required");
  assert.equal(await categoryOf(F.pA), "decoratiuni_casa");

  // în evaluare (PENDING_REVIEW): la fel ca ELIGIBLE
  const path = `/api/admin/marketplace/stores/${F.sA.id}/status`;
  assert.equal((await http("POST", path, { token: F.tokens.admin, body: { status: "PENDING_REVIEW", reason: "Evaluare cerută pentru intrarea în marketplace." } })).status, 200);
  try {
    const review = await patch(F.pA, { category: "" });
    assert.equal(review.status, 400);
    assert.equal(review.json?.error, "category_required");
    assert.equal(await categoryOf(F.pA), "decoratiuni_casa");
  } finally {
    await http("POST", path, { token: F.tokens.admin, body: { status: "ELIGIBLE", reason: "Admin aprobă intrarea în marketplace după evaluare." } });
  }
});
