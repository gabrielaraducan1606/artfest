// src/routes/productLimits.pg.test.js
//
// Limita de produse pe magazin (services/productLimits.js) pe rutele REALE și PostgreSQL REAL:
//   sub limită / la limită / peste limită; editarea și comandarea produselor existente peste limită;
//   upgrade și downgrade; derogarea individuală; creări simultane (advisory lock); calea comună a
//   duplicării, importului CSV și importului extern (createProductWithinLimit).
// Limitele de test sunt mici (Basic 2, Pro 4) și există DOAR în baza locală de test.
//
// OPT-IN: PRODUCT_LIMITS_PG_URL spre o bază LOCALĂ de test (127.0.0.1 / localhost, „test” în nume), cu
// migrațiile aplicate și FĂRĂ rânduri SubscriptionPlan basic / pro (testul le creează). Altfel se sare.
//
//   PRODUCT_LIMITS_PG_URL=postgresql://postgres@127.0.0.1:55441/limits_test \
//   npm run test:backend:file -- src/routes/productLimits.pg.test.js

import { after, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";

const URL_ = process.env.PRODUCT_LIMITS_PG_URL || "";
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
  JWT_SECRET: process.env.JWT_SECRET || "test-secret",
});
const skip = safe ? false : "PRODUCT_LIMITS_PG_URL lipsește sau nu e o bază locală de test";

const IMG = "https://pub.example.r2.dev/products/u-lim/a.jpg";
let server, baseUrl, prisma, limits, category, notice, type, plans;
const restores = [];

async function makeStore(label) {
  const user = await prisma.user.create({ data: { email: `lim-${randomUUID()}@example.com`, passwordHash: "x", firstName: "L", lastName: "L", role: "VENDOR" } });
  const vendor = await prisma.vendor.create({ data: { userId: user.id, displayName: label, isActive: true } });
  const service = await prisma.vendorService.create({ data: { vendorId: vendor.id, typeId: type.id, status: "ACTIVE", isActive: true } });
  const slug = `lim-${randomUUID().slice(0, 8)}`;
  await prisma.serviceProfile.create({ data: { serviceId: service.id, slug, displayName: label } });
  return { user, vendor, service, slug, as: { sub: user.id, role: "VENDOR" } };
}
const seedProducts = (serviceId, n, extra = {}) =>
  prisma.product.createMany({
    data: Array.from({ length: n }, (_, i) => ({ serviceId, title: `Existent ${i + 1}`, priceCents: 1000 + i, images: [IMG], category, readyQty: 5, moderationStatus: "APPROVED", isActive: true, ...extra })),
  });
const subscribe = (vendorId, code) =>
  prisma.vendorSubscription.create({
    data: { vendorId, planId: plans[code].id, status: "active", startAt: new Date(Date.now() - 86400000), endAt: new Date(Date.now() + 30 * 86400000), stripeSubscriptionId: `sub_test_${randomUUID().slice(0, 8)}` },
  });

before(async () => {
  if (skip) return;
  ({ prisma } = await import("../db.js"));
  limits = await import("../services/productLimits.js");
  const { CATEGORIES_DETAILED } = await import("../constants/categories.js");
  category = CATEGORIES_DETAILED[0].key;
  notice = (await import("../lib/gpsrNoticeVersions.js")).CURRENT_GPSR_NOTICE_VERSION;
  type = (await prisma.serviceType.findFirst({ where: { code: "products" } })) || (await prisma.serviceType.create({ data: { code: "products", name: "Produse" } }));
  plans = {
    basic: await prisma.subscriptionPlan.upsert({ where: { code: "basic" }, update: { maxProducts: 2 }, create: { code: "basic", name: "Basic", priceCents: 0, maxProducts: 2 } }),
    pro: await prisma.subscriptionPlan.upsert({ where: { code: "pro" }, update: { maxProducts: 4 }, create: { code: "pro", name: "Pro", priceCents: 14900, maxProducts: 4 } }),
    business: await prisma.subscriptionPlan.upsert({ where: { code: "business" }, update: { maxProducts: null }, create: { code: "business", name: "Business", priceCents: 29900, maxProducts: null } }),
  };

  restores.push(
    mock.module("../api/auth.js", {
      namedExports: {
        authRequired: (req, res, next) => {
          const raw = req.get("x-test-user");
          if (!raw) return res.status(401).json({ error: "unauthorized" });
          req.user = JSON.parse(raw);
          next();
        },
        optionalAuth: (_req, _res, next) => next(),
        enforceTokenVersion: (_req, _res, next) => next(),
        requireRole: (...roles) => (req, res, next) => (roles.flat().includes(req.user?.role) ? next() : res.status(403).json({ error: "forbidden" })),
        signToken: () => "token",
      },
    })
  );
  restores.push(mock.module("../middleware/vendorAccessRequired.js", { namedExports: { vendorAccessRequired: (_q, _s, next) => next() } }));
  restores.push(mock.module("../lib/openai.js", { namedExports: { openai: {} } }));
  const images = await import("../lib/productImageUrls.js?real");
  restores.push(mock.module("../lib/productImageUrls.js", { namedExports: { ...images, enforceVendorProductImageUrls: async () => true } }));

  const { default: express } = await import("express");
  const { default: vendorProducts } = await import("./vendorProductRoutes.js");
  const { default: cartRoutes } = await import("./cartRoutes.js");
  const app = express();
  app.use(express.json());
  app.use("/api", vendorProducts);
  app.use("/api", cartRoutes);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  restores.forEach((r) => r.restore());
  if (prisma) await prisma.$disconnect();
});

async function call(method, path, body, user) {
  const quiet = ["error", "info", "warn", "log"].map((k) => mock.method(console, k, () => {}));
  try {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { "content-type": "application/json", "x-test-user": JSON.stringify(user) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  } finally {
    quiet.forEach((m) => m.mock.restore());
  }
}
const payload = (title) => ({
  title,
  description: "Produs de test pentru limită.",
  price: 45,
  images: [IMG],
  category,
  orderMode: "READY_TO_BUY",
  availability: "READY",
  readyQty: 3,
  isOwnManufacturer: false,
  manufacturerName: "Producător Test SRL",
  manufacturerAddress: "Str. Test 1, București",
  manufacturerEmail: "producator@example.com",
  manufacturerInEU: true,
  safetyWarnings: "",
  isForChildren: false,
  gpsrConfirmation: { accepted: true, noticeVersion: notice, source: "smart_listing" },
});
const create = (store, title) => call("POST", `/api/vendors/store/${store.slug}/products`, payload(title), store.as);
const getLimits = (store) => call("GET", `/api/vendors/store/${store.slug}/products/limits`, undefined, store.as);
const countOf = (store) => prisma.product.count({ where: { serviceId: store.service.id } });

test("sub limită și la limită: Basic (2) creează până la limită, apoi 402 cu mesaj clar", { skip }, async () => {
  const store = await makeStore("Sub limită");
  assert.equal((await create(store, "Primul")).status, 201);
  assert.deepEqual(
    (({ maxProducts, currentProducts, canAdd, remaining, overLimit }) => ({ maxProducts, currentProducts, canAdd, remaining, overLimit }))((await getLimits(store)).body),
    { maxProducts: 2, currentProducts: 1, canAdd: true, remaining: 1, overLimit: false }
  );
  assert.equal((await create(store, "Al doilea")).status, 201);
  const blocked = await create(store, "Al treilea");
  assert.equal(blocked.status, 402);
  assert.equal(blocked.body.reason, "products_limit_reached");
  assert.match(blocked.body.message, /rămân disponibile/);
  assert.equal(await countOf(store), 2);
});

test("peste limită (furnizor existent): nimic ascuns / dezactivat; editare, preț, stoc și comandă permise; doar crearea refuzată", { skip }, async () => {
  const store = await makeStore("Peste limită");
  await seedProducts(store.service.id, 5);
  const before = await prisma.product.findMany({ where: { serviceId: store.service.id }, select: { id: true, isActive: true, isHidden: true, moderationStatus: true }, orderBy: { title: "asc" } });

  const lim = (await getLimits(store)).body;
  assert.deepEqual([lim.maxProducts, lim.currentProducts, lim.canAdd, lim.overLimit, lim.remaining], [2, 5, false, true, 0]);
  const blocked = await create(store, "Încă unul");
  assert.equal(blocked.status, 402);
  assert.match(blocked.body.message, /eliberează locuri.*abonament superior/);

  // editarea unui produs existent (titlu, preț, stoc) rămâne permisă
  const id = before[0].id;
  const put = await call("PUT", `/api/vendors/products/${id}`, { title: "Existent editat", price: 99, readyQty: 9 }, store.as);
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const edited = await prisma.product.findUnique({ where: { id }, select: { title: true, priceCents: true, readyQty: true, isActive: true, isHidden: true } });
  assert.deepEqual([edited.title, edited.priceCents, edited.readyQty, edited.isActive, edited.isHidden], ["Existent editat", 9900, 9, true, false]);

  // vizibilitatea celorlalte produse e neschimbată, iar ele se pot comanda
  const after = await prisma.product.findMany({ where: { serviceId: store.service.id, id: { not: id } }, select: { id: true, isActive: true, isHidden: true, moderationStatus: true }, orderBy: { title: "asc" } });
  assert.deepEqual(after, before.filter((p) => p.id !== id));
  const buyer = await prisma.user.create({ data: { email: `buy-${randomUUID()}@example.com`, passwordHash: "x", firstName: "B", lastName: "B", role: "USER" } });
  const add = await call("POST", "/api/cart/add", { productId: after[0].id, qty: 1 }, { sub: buyer.id, role: "USER" });
  assert.ok([200, 201].includes(add.status), JSON.stringify(add.body));
  assert.equal(await countOf(store), 5, "niciun produs șters sau adăugat");
});

test("upgrade și downgrade: limita urmează planul efectiv; produsele rămân", { skip }, async () => {
  const store = await makeStore("Upgrade");
  await seedProducts(store.service.id, 3);
  assert.equal((await create(store, "Basic peste")).status, 402, "Basic 2, are 3");
  const sub = await subscribe(store.vendor.id, "pro"); // Pro 4
  assert.equal((await create(store, "Pro 4")).status, 201);
  assert.equal((await create(store, "Pro 5")).status, 402);
  // downgrade (abonamentul Pro expirat): limita Basic; cele 4 produse rămân active
  await prisma.vendorSubscription.update({ where: { id: sub.id }, data: { status: "expired", endAt: new Date(Date.now() - 10 * 86400000) } });
  assert.equal((await create(store, "După downgrade")).status, 402);
  assert.equal(await prisma.product.count({ where: { serviceId: store.service.id, isActive: true } }), 4);
  // Business: nelimitat
  await subscribe(store.vendor.id, "business");
  assert.equal((await create(store, "Business")).status, 201);
  assert.equal((await getLimits(store)).body.maxProducts, null);
});

test("derogarea individuală are prioritate: -1 nelimitat, număr = limita lui", { skip }, async () => {
  const store = await makeStore("Derogare");
  await seedProducts(store.service.id, 2);
  await prisma.vendor.update({ where: { id: store.vendor.id }, data: { productLimitOverride: -1 } });
  assert.equal((await create(store, "Nelimitat")).status, 201);
  await prisma.vendor.update({ where: { id: store.vendor.id }, data: { productLimitOverride: 4 } });
  assert.equal((await create(store, "Derogare 4")).status, 201);
  assert.equal((await create(store, "Derogare 5")).status, 402);
});

test("cereri simultane: un singur loc liber -> o singură creare reușește", { skip }, async () => {
  const store = await makeStore("Simultan");
  await seedProducts(store.service.id, 1); // Basic 2: un loc liber
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => create(store, `Paralel ${i}`)));
  const statuses = results.map((r) => r.status).sort();
  assert.equal(statuses.filter((s) => s === 201).length, 1, JSON.stringify(statuses));
  assert.equal(statuses.filter((s) => s === 402).length, 5);
  assert.equal(await countOf(store), 2);
});

test("duplicare / import CSV / import extern: aceeași regulă (createProductWithinLimit + assertProductCreationAllowed)", { skip }, async () => {
  const store = await makeStore("În masă");
  await seedProducts(store.service.id, 1);
  const make = (title) =>
    limits.createProductWithinLimit({ db: prisma, serviceId: store.service.id, create: (tx) => tx.product.create({ data: { serviceId: store.service.id, title, priceCents: 500, images: [IMG], category } }) });
  // import în masă: rândurile peste limită sunt refuzate, cele în limită create
  const outcomes = [];
  for (const title of ["Rând 1", "Rând 2", "Rând 3"]) {
    try {
      await make(title);
      outcomes.push("creat");
    } catch (error) {
      outcomes.push(error instanceof limits.ProductLimitError ? "limită" : `eroare ${error.message}`);
    }
  }
  assert.deepEqual(outcomes, ["creat", "limită", "limită"]);
  // simultan pe calea comună
  const store2 = await makeStore("În masă paralel");
  const make2 = (title) =>
    limits.createProductWithinLimit({ db: prisma, serviceId: store2.service.id, create: (tx) => tx.product.create({ data: { serviceId: store2.service.id, title, priceCents: 500, images: [IMG], category } }) });
  const settled = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => make2(`P${i}`)));
  assert.equal(settled.filter((s) => s.status === "fulfilled").length, 2);
  assert.ok(settled.filter((s) => s.status === "rejected").every((s) => s.reason instanceof limits.ProductLimitError));
  assert.equal(await countOf(store2), 2);
});

test("import WooCommerce (date simulate, fără magazin real): produsele noi ocupă locuri; peste limită = eroare clară, fără produs creat", { skip }, async () => {
  const { importExternalProduct } = await import("../integrations/core/importService.js");
  const { IntegrationError } = await import("../integrations/core/errors.js");
  const store = await makeStore("Import Woo");
  await seedProducts(store.service.id, 1); // Basic 2: un loc liber
  const connection = await prisma.externalStoreConnection.create({
    data: { vendorId: store.vendor.id, platform: "WOOCOMMERCE", shopUrl: "https://magazin-simulat.example", activeShopKey: `simulat-${randomUUID()}`, credentialsCipher: Buffer.from("simulat") },
  });
  const plan = (externalProductId) => ({
    confirmed: true,
    externalProductId,
    externalSku: `SKU-${externalProductId}`,
    externalType: "simple",
    warnings: [],
    variants: [],
    productStockLink: null,
    product: { title: `Importat ${externalProductId}`, description: "Simulat", priceCents: 3500, images: [], category, availability: "READY", readyQty: 2, orderMode: "DIRECT", stockScope: "PRODUCT", customSchema: [] },
  });
  // fără rețea: imaginile și moderarea sunt înlocuite
  const run = (id) =>
    importExternalProduct({ db: prisma, connection, plan: plan(id), serviceId: store.service.id, ownerUserId: store.user.id, copyImages: async () => ({ urls: [], failed: [] }), afterCreate: async () => {} });

  assert.equal((await run("woo-1")).status, "imported");
  await assert.rejects(run("woo-2"), (e) => e instanceof IntegrationError && e.code === "products_limit_reached" && /rămân disponibile/.test(e.message) && e.retryable === false);
  // reîncercarea unui produs deja importat rămâne „duplicate” (nu ocupă un loc nou)
  assert.equal((await run("woo-1")).status, "duplicate");
  assert.equal(await countOf(store), 2);
  assert.equal(await prisma.externalProductLink.count({ where: { connectionId: connection.id } }), 1);
  // după upgrade la Pro (4): importul continuă
  await subscribe(store.vendor.id, "pro");
  assert.equal((await run("woo-2")).status, "imported");
  assert.equal(await countOf(store), 3);
});
