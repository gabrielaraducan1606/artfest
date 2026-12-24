// src/routes/productFormLegacyCompat.pg.test.js
//
// Compatibilitatea formularului NOU de produs (Smart Listing la furnizor + editorul compact din Admin) cu
// produsele create de versiunile ANTERIOARE ale formularelor / importurilor. Pe rutele REALE și PostgreSQL REAL:
//   1. produse în formatele vechi, scrise direct în bază (variante cu stoc pe variantă, personalizări +
//      grupuri repetate, categorii multiple, precomandă, cod de reducere activ, produs din comenzi existente,
//      produs foarte vechi cu câmpuri nule / colorVariants);
//   2. deschidere în formular -> fără nicio modificare, payloadul e GOL (valorile implicite pentru produsele
//      noi nu se trimit);
//   3. salvare a unui singur câmp (furnizor: titlul; Admin: descrierea; furnizor: grupul de disponibilitate)
//      -> se compară TOT rândul Product + variantele + categoriile + legăturile (reduceri, comenzi, coș)
//      înainte / după: se schimbă doar câmpul editat (+ updatedAt și, unde e cazul, moderarea);
//   4. produsul rămâne comandabil: POST /api/cart/add cu aceleași opțiuni ca înainte, același preț.
// Autentificarea e simulată (antetul x-test-user); OpenAI simulat; fără rețea.
//
// OPT-IN: rulează doar cu PRODUCT_FORM_COMPAT_PG_URL spre o bază LOCALĂ de test (127.0.0.1 / localhost,
// numele conține „test”), cu migrațiile aplicate. Altfel se sare.
//
//   PRODUCT_FORM_COMPAT_PG_URL=postgresql://postgres@127.0.0.1:55441/formcompat_test \
//   npm run test:backend:file -- src/routes/productFormLegacyCompat.pg.test.js

import { after, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";

const URL_ = process.env.PRODUCT_FORM_COMPAT_PG_URL || "";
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
const skip = safe ? false : "PRODUCT_FORM_COMPAT_PG_URL lipsește sau nu e o bază locală de test";

const IMG = (n) => `https://pub.example.r2.dev/products/u/${n}.jpg`;
let server, baseUrl, prisma, adminForm, vendorEdit, admin, vendorUser, client, service, cats;
const restores = [];
const P = {}; // produsele vechi, pe nume

const FUTURE = new Date(Date.now() + 40 * 86400000);
FUTURE.setUTCHours(0, 0, 0, 0);

before(async () => {
  if (skip) return;
  ({ prisma } = await import("../db.js"));
  adminForm = await import("../../../frontend/src/pages/Admin/AdminDesktop/tabs/adminProductEditForm.js");
  vendorEdit = await import("../../../frontend/src/features/smartListing/smartListingEdit.js");
  const { CATEGORIES_DETAILED } = await import("../constants/categories.js");
  cats = CATEGORIES_DETAILED.map((c) => c.key).filter((k) => k !== "cadouri");

  admin = await prisma.user.create({ data: { email: `adm-${randomUUID()}@example.com`, passwordHash: "x", firstName: "A", lastName: "A", role: "ADMIN" } });
  vendorUser = await prisma.user.create({ data: { email: `ven-${randomUUID()}@example.com`, passwordHash: "x", firstName: "V", lastName: "V", role: "VENDOR" } });
  client = await prisma.user.create({ data: { email: `cli-${randomUUID()}@example.com`, passwordHash: "x", firstName: "C", lastName: "C", role: "USER" } });
  const vendor = await prisma.vendor.create({ data: { userId: vendorUser.id, displayName: "Atelier compat", isActive: true } });
  const type = (await prisma.serviceType.findFirst({ where: { code: "products" } })) || (await prisma.serviceType.create({ data: { code: "products", name: "Produse" } }));
  service = await prisma.vendorService.create({ data: { vendorId: vendor.id, typeId: type.id, status: "ACTIVE", isActive: true } });
  await prisma.serviceProfile.create({ data: { serviceId: service.id, slug: `compat-${randomUUID().slice(0, 8)}`, displayName: "Atelier compat" } });

  const base = { serviceId: service.id, moderationStatus: "APPROVED", approvedAt: new Date("2025-03-01"), isActive: true };

  // (1) foarte vechi: câmpuri nule, colorVariants vechi, fără orderMode explicit, fără GPSR / greutate
  P.legacyMinimal = await prisma.product.create({
    data: { ...base, title: "Brățară veche", priceCents: 3900, images: [IMG("v1")], category: cats[0], readyQty: null, colorVariants: { rosu: IMG("v1") }, createdAt: new Date("2024-05-01") },
  });

  // (2) variante cu stoc pe variantă + prețuri pe opțiuni + suprascriere de combinație
  P.variants = await prisma.product.create({
    data: {
      ...base,
      title: "Cană cu variante",
      description: "Ceramică.",
      priceCents: 4500,
      images: [IMG("c1"), IMG("c2")],
      category: cats[1],
      orderMode: "OPTIONS",
      stockScope: "VARIANT",
      optionsSchema: [
        { key: "marime", label: "Mărime", type: "select", required: true, stockAxis: true, options: [{ value: "Mică", priceDeltaCents: 0 }, { value: "Mare", priceDeltaCents: 1000 }] },
        { key: "culoare", label: "Culoare", type: "select", required: true, stockAxis: true, options: ["Alb", "Negru"] },
      ],
      availability: "READY",
      readyQty: 4, // totalul variantelor (inventoryService), ca în date reale
      variants: {
        create: [
          { combinationKey: JSON.stringify({ culoare: "Alb", marime: "Mică" }), selections: { marime: "Mică", culoare: "Alb" }, label: "Mică / Alb", sku: "CANA-MA", stockMode: "OWN", stockQty: 3 },
          { combinationKey: JSON.stringify({ culoare: "Negru", marime: "Mare" }), selections: { marime: "Mare", culoare: "Negru" }, label: "Mare / Negru", stockMode: "OWN", stockQty: 1 },
        ],
      },
    },
  });

  // (3) personalizare: câmpuri text + încărcare, grupuri repetate, la comandă
  P.custom = await prisma.product.create({
    data: {
      ...base,
      title: "Tablou personalizat",
      priceCents: 12000,
      images: [IMG("t1")],
      category: cats[2],
      orderMode: "OPTIONS",
      acceptsCustom: true,
      availability: "MADE_TO_ORDER",
      leadTimeDays: 7,
      readyQty: null,
      customSchema: [
        { key: "nume", label: "Nume", type: "text", required: true, maxLength: 40 },
        { key: "poza", label: "Fotografie", type: "image", required: false },
      ],
      repeatedGroups: [{ key: "persoane", label: "Persoane", min: 1, max: 4, fields: [{ key: "nume", label: "Nume", type: "text", required: true }] }],
      specialNotes: "Se lucrează după confirmarea fotografiei.",
    },
  });

  // (4) categorii multiple + taguri + câmpuri descriptive
  P.multiCat = await prisma.product.create({
    data: {
      ...base,
      title: "Lumânare decor",
      priceCents: 2500,
      images: [IMG("l1"), IMG("l2"), IMG("l3")],
      category: cats[3],
      styleTags: ["rustic", "minimalist"],
      occasionTags: ["nunta"],
      materialMain: "ceară de soia",
      technique: "turnare",
      dimensions: "8 x 6 cm",
      color: "alb",
      careInstructions: "Nu lăsa nesupravegheată.",
      shippingWeightGrams: 300,
      shippingLengthCm: 10,
      shippingWidthCm: 10,
      shippingHeightCm: 12,
      readyQty: 12,
      additionalCategories: { create: [{ category: cats[4] }, { category: cats[5] }] },
    },
  });

  // (5) precomandă cu dată de expediere
  P.preorder = await prisma.product.create({
    data: { ...base, title: "Glob de Crăciun (precomandă)", priceCents: 6000, images: [IMG("g1")], category: cats[0], availability: "PREORDER", nextShipDate: FUTURE, readyQty: 0, leadTimeDays: 14 },
  });

  // (6) reducere activă: cod de reducere pe produse selectate
  P.discounted = await prisma.product.create({
    data: { ...base, title: "Colier cu reducere", priceCents: 8000, images: [IMG("x1")], category: cats[1], readyQty: 5, isOwnManufacturer: true, manufacturerInEU: true, isForChildren: false },
  });
  const code = await prisma.discountCode.create({
    data: { code: `COMPAT${randomUUID().slice(0, 6).toUpperCase()}`, ownerType: "VENDOR", scope: "SELECTED_PRODUCTS", fundingSource: "VENDOR", vendorId: vendor.id },
  }).catch(async (error) => {
    // schema poate cere alte câmpuri obligatorii; fără ele, legătura nu e testabilă aici
    throw new Error(`discountCode.create: ${error.message}`);
  });
  await prisma.discountCodeProduct.create({ data: { discountCodeId: code.id, productId: P.discounted.id } });

  // (7) produs din comenzi existente (snapshotul comenzii trebuie să rămână neatins)
  P.ordered = await prisma.product.create({
    data: { ...base, title: "Set farfurii", priceCents: 15000, images: [IMG("f1")], category: cats[2], readyQty: 2, orderMode: "OPTIONS", optionsSchema: [{ key: "model", label: "Model", type: "select", required: true, options: ["Floral", "Simplu"] }] },
  });
  const order = await prisma.order.create({
    data: { paymentMethod: "COD", subtotal: "150.00", shippingTotal: "20.00", total: "170.00", shippingAddress: { name: "Client" }, orderNumber: `CMP-${randomUUID().slice(0, 8)}`, userId: client.id },
  });
  const shipment = await prisma.shipment.create({ data: { orderId: order.id, vendorId: vendor.id } });
  await prisma.shipmentItem.create({ data: { shipmentId: shipment.id, productId: P.ordered.id, title: "Set farfurii", qty: 1, price: "150.00" } });

  restores.push(
    mock.module("../api/auth.js", {
      namedExports: {
        authRequired: (req, res, next) => {
          const raw = req.get("x-test-user");
          if (!raw) return res.status(401).json({ error: "unauthorized" });
          req.user = JSON.parse(raw);
          next();
        },
        optionalAuth: (req, _res, next) => {
          const raw = req.get("x-test-user");
          if (raw) req.user = JSON.parse(raw);
          next();
        },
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
  const { default: adminProducts } = await import("./adminProducts.js");
  const { default: adminEdit } = await import("./adminProductEditRoutes.js");
  const { default: vendorProducts } = await import("./vendorProductRoutes.js");
  const { default: cartRoutes } = await import("./cartRoutes.js");
  const app = express();
  app.use(express.json());
  app.use("/api/admin", adminProducts);
  app.use("/api/admin", adminEdit);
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
const asAdmin = () => ({ sub: admin.id, role: "ADMIN" });
const asVendor = () => ({ sub: vendorUser.id, role: "VENDOR" });
const asClient = () => ({ sub: client.id, role: "USER" });

/** Instantaneul complet din bază: rândul Product + relațiile care nu trebuie atinse. */
async function dbSnapshot(id) {
  const product = await prisma.product.findUnique({
    where: { id },
    include: {
      variants: { orderBy: { combinationKey: "asc" } },
      additionalCategories: { select: { category: true }, orderBy: { category: "asc" } },
      discountCodeProducts: { select: { discountCodeId: true } },
      storeCategories: true,
    },
  });
  const shipmentItems = await prisma.shipmentItem.findMany({ where: { productId: id }, orderBy: { id: "asc" } });
  return JSON.parse(JSON.stringify({ ...product, shipmentItems }));
}

/** Câmpurile diferite între două instantanee (chei de prim nivel; variantele: fără updatedAt). */
function diffKeys(a, b, ignore = ["updatedAt"]) {
  const norm = (v) => JSON.stringify(v, (k, val) => (k === "updatedAt" ? undefined : val));
  return Object.keys({ ...a, ...b })
    .filter((k) => !ignore.includes(k))
    .filter((k) => norm(a[k]) !== norm(b[k]))
    .sort();
}

// la salvarea unui produs APROBAT, moderarea se poate relua (câmpuri de moderare) - documentat separat
const MODERATION_KEYS = ["moderationStatus", "moderationMessage", "submittedAt", "reviewedAt", "reviewedByUserId", "approvedAt", "aiModeration"];
const withoutModeration = (keys) => keys.filter((k) => !MODERATION_KEYS.includes(k));

const openVendor = async (id) => {
  const res = await call("GET", `/api/vendors/products/${id}`, undefined, asVendor());
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return vendorEdit.editFormFromProduct(res.body);
};
const openAdmin = async (id) => {
  const res = await call("GET", `/api/admin/products/${id}`, undefined, asAdmin());
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return adminForm.productToAdminForm(res.body);
};

const NAMES = () => Object.keys(P);
const shiftDay = (value) => {
  const d = new Date(String(value).length <= 10 ? `${value}T00:00:00Z` : value);
  d.setUTCDate(d.getUTCDate() + 1);
  return String(value).length <= 10 ? d.toISOString().slice(0, 10) : d.toISOString();
};

const CART_LINES = () => ({
  legacyMinimal: {},
  variants: { selectedOptions: { marime: "Mare", culoare: "Negru" } },
  custom: { customAnswers: { nume: "Ana" }, repeatedGroupAnswers: { persoane: [{ nume: "Ana" }] } },
  multiCat: {},
  preorder: {},
  discounted: {},
  ordered: { selectedOptions: { model: "Floral" } },
});

async function addAll(user) {
  const out = {};
  for (const [name, body] of Object.entries(CART_LINES())) {
    const res = await call("POST", "/api/cart/add", { productId: P[name].id, qty: 1, ...body }, user);
    out[name] = { status: res.status, error: res.body?.error || null };
  }
  return out;
}
const cartBefore = {};

test("înainte de orice salvare: ce produse vechi intră în coș (reper)", { skip }, async () => {
  const buyer = await prisma.user.create({ data: { email: `buy0-${randomUUID()}@example.com`, passwordHash: "x", firstName: "B", lastName: "B", role: "USER" } });
  Object.assign(cartBefore, await addAll({ sub: buyer.id, role: "USER" }));
  console.log("COS_INAINTE", JSON.stringify(cartBefore));
});
const report = {};

test("deschidere fără modificări: payload GOL în ambele formulare (valorile implicite nu se trimit)", { skip }, async () => {
  for (const name of NAMES()) {
    const id = P[name].id;
    const vf = await openVendor(id);
    const { payload, changed } = vendorEdit.buildEditPayload(vf, structuredClone(vf));
    assert.deepEqual(changed, [], `${name}: furnizor - câmpuri considerate schimbate fără editare: ${changed.join(", ")}`);
    assert.deepEqual(Object.keys(payload).filter((k) => k !== "gpsrConfirmation"), [], `${name}: furnizor - payload`);
    const af = await openAdmin(id);
    const patch = adminForm.buildAdminProductPatch(af, structuredClone(af));
    assert.deepEqual(Object.keys(patch), [], `${name}: Admin - payload fără editare: ${Object.keys(patch).join(", ")}`);
  }
});

test("furnizor: salvarea titlului nu schimbă nimic altceva (rând complet, variante, categorii, reduceri, comenzi)", { skip }, async () => {
  for (const name of NAMES()) {
    const id = P[name].id;
    const beforeDb = await dbSnapshot(id);
    const vf = await openVendor(id);
    const edited = { ...structuredClone(vf), title: `${vf.title} (editat)` };
    const { payload, changed } = vendorEdit.buildEditPayload(vf, edited);
    assert.deepEqual(changed, ["title"], `${name}: payload`);
    const res = await call("PUT", `/api/vendors/products/${id}`, payload, asVendor());
    assert.equal(res.status, 200, `${name}: ${JSON.stringify(res.body)}`);
    const afterDb = await dbSnapshot(id);
    const all = diffKeys(beforeDb, afterDb);
    (report[name] ||= {}).vendorTitle = all;
    for (const k of withoutModeration(all)) if (k !== "title") console.log("DIFF", name, k, JSON.stringify(beforeDb[k]), "->", JSON.stringify(afterDb[k]));
    assert.deepEqual(withoutModeration(all), ["title"], `${name}: furnizor a schimbat și: ${withoutModeration(all).join(", ")}`);
  }
});

test("Admin: salvarea descrierii nu schimbă nimic altceva", { skip }, async () => {
  for (const name of NAMES()) {
    const id = P[name].id;
    const beforeDb = await dbSnapshot(id);
    const af = await openAdmin(id);
    const edited = { ...structuredClone(af), description: `Descriere nouă pentru ${name}.` };
    const patch = adminForm.buildAdminProductPatch(af, edited);
    assert.deepEqual(Object.keys(patch), ["description"], `${name}: payload Admin`);
    assert.equal(adminForm.validateAdminProductForm(edited, patch), "", `${name}: validare Admin`);
    const res = await call("PATCH", `/api/admin/products/${id}`, patch, asAdmin());
    assert.equal(res.status, 200, `${name}: ${JSON.stringify(res.body)}`);
    const afterDb = await dbSnapshot(id);
    const all = diffKeys(beforeDb, afterDb);
    (report[name] ||= {}).adminDescription = all;
    assert.deepEqual(withoutModeration(all), ["description"], `${name}: Admin a schimbat și: ${withoutModeration(all).join(", ")}`);
  }
});

test("furnizor: grupul de disponibilitate (stoc / termen) păstrează variantele, opțiunile și personalizarea", { skip }, async () => {
  const cases = {
    legacyMinimal: (f) => ({ ...f, readyQty: 4 }),
    custom: (f) => ({ ...f, leadTimeDays: 10 }),
    // precomandă: data de expediere mutată cu o zi, în formatul formularului
    preorder: (f) => ({ ...f, nextShipDate: shiftDay(f.nextShipDate) }),
    ordered: (f) => ({ ...f, readyQty: 3 }),
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const id = P[name].id;
    const beforeDb = await dbSnapshot(id);
    const vf = await openVendor(id);
    const { payload, changed } = vendorEdit.buildEditPayload(vf, mutate(structuredClone(vf)));
    assert.ok(changed.length > 0, `${name}: nimic de salvat`);
    const res = await call("PUT", `/api/vendors/products/${id}`, payload, asVendor());
    assert.equal(res.status, 200, `${name}: ${JSON.stringify(res.body)}`);
    const afterDb = await dbSnapshot(id);
    const all = withoutModeration(diffKeys(beforeDb, afterDb));
    (report[name] ||= {}).vendorAvailability = { sent: Object.keys(payload).sort(), changed: all };
    if (name === "preorder") {
      assert.deepEqual(all, ["nextShipDate"], "precomandă: doar data expedierii se schimbă");
      assert.deepEqual([afterDb.leadTimeDays, afterDb.readyQty], [14, 0], "termenul și stocul existente păstrate");
    }
    // nu se ating: opțiunile, personalizarea, variantele, categoriile, comenzile, reducerile
    for (const key of ["optionsSchema", "customSchema", "repeatedGroups", "quoteSchema", "orderMode", "acceptsCustom", "variants", "additionalCategories", "shipmentItems", "discountCodeProducts", ...(name === "preorder" ? [] : ["nextShipDate"]), "availability", "stockScope", "priceCents"]) {
      assert.ok(!all.includes(key), `${name}: s-a schimbat ${key} (trimis: ${Object.keys(payload).join(", ")})`);
    }
  }
});

test("după salvări: produsele comandabile înainte rămân comandabile (sau motivul e moderarea reluată)", { skip }, async () => {
  const after = await addAll(asClient());
  const states = {};
  for (const name of NAMES()) states[name] = (await prisma.product.findUnique({ where: { id: P[name].id }, select: { moderationStatus: true } })).moderationStatus;
  console.log("COS_DUPA", JSON.stringify(after), "MODERARE", JSON.stringify(states));
  for (const name of NAMES()) {
    if (![200, 201].includes(cartBefore[name]?.status)) continue; // nu era comandabil nici înainte
    if (states[name] !== "APPROVED") continue; // reverificare după editare (regula de moderare existentă)
    assert.ok([200, 201].includes(after[name].status), `${name}: comandabil înainte, acum ${after[name].status} ${after[name].error}`);
  }
  // comanda existentă a rămas neatinsă
  const [snapItem] = await prisma.shipmentItem.findMany({ where: { productId: P.ordered.id } });
  assert.deepEqual([snapItem.title, snapItem.qty, String(snapItem.price)], ["Set farfurii", 1, "150"]);
  console.log("RAPORT_COMPAT", JSON.stringify(report));
});

test("după reaprobare (doar pe baza de test): datele salvate se comandă cu același preț ca înainte", { skip }, async () => {
  const { resolveVariantPricing } = await import("../lib/variantPricing.js");
  // simulează aprobarea Adminului după reverificare - DOAR pe baza locală de test
  await prisma.product.updateMany({ where: { id: { in: NAMES().map((n) => P[n].id) } }, data: { moderationStatus: "APPROVED" } });
  const buyer = await prisma.user.create({ data: { email: `buy2-${randomUUID()}@example.com`, passwordHash: "x", firstName: "B", lastName: "B", role: "USER" } });
  const after = await addAll({ sub: buyer.id, role: "USER" });
  const expected = { legacyMinimal: 3900, variants: 5500, custom: 12000, multiCat: 2500, preorder: 6000, discounted: 8000, ordered: 15000 };
  for (const [name, body] of Object.entries(CART_LINES())) {
    assert.ok([200, 201].includes(after[name].status), `${name}: după salvare ${after[name].status} ${after[name].error}`);
    const product = await prisma.product.findUnique({ where: { id: P[name].id } });
    const pricing = resolveVariantPricing(product, body.selectedOptions || {}, { repeatedGroupAnswers: body.repeatedGroupAnswers || {}, qty: 1 });
    assert.equal(pricing.unitPriceCents, expected[name], `${name}: prețul unitar`);
  }
  // variantele cu stoc propriu: neatinse de salvări
  const variants = await prisma.productVariant.findMany({ where: { productId: P.variants.id }, orderBy: { combinationKey: "asc" } });
  assert.deepEqual(variants.map((v) => [v.label, v.sku, v.stockMode, v.stockQty, v.isActive]), [["Mică / Alb", "CANA-MA", "OWN", 3, true], ["Mare / Negru", null, "OWN", 1, true]]);
});

test("precomandă: schimbarea explicită a tipului aplică regulile noului tip; valori invalide refuzate", { skip }, async () => {
  // gata de livrare -> precomandă (tip schimbat explicit): regulile precomenzii, stocul vechi nu se preia
  const id = P.multiCat.id;
  const res = await call("PUT", `/api/vendors/products/${id}`, { availability: "PREORDER", nextShipDate: FUTURE.toISOString(), leadTimeDays: null, readyQty: null }, asVendor());
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const row = await prisma.product.findUnique({ where: { id }, select: { availability: true, leadTimeDays: true, readyQty: true, nextShipDate: true } });
  assert.deepEqual([row.availability, row.leadTimeDays, row.readyQty], ["PREORDER", null, null]);
  // precomandă păstrată, termen explicit invalid -> 400 (validarea rămâne)
  const bad = await call("PUT", `/api/vendors/products/${P.preorder.id}`, { availability: "PREORDER", leadTimeDays: -3 }, asVendor());
  assert.equal(bad.status, 400, JSON.stringify(bad.body));
  // precomandă -> gata de livrare: regulile stocului (cantitatea trimisă)
  const ready = await call("PUT", `/api/vendors/products/${P.preorder.id}`, { availability: "READY", readyQty: 7 }, asVendor());
  assert.equal(ready.status, 200, JSON.stringify(ready.body));
  const after = await prisma.product.findUnique({ where: { id: P.preorder.id }, select: { availability: true, readyQty: true, nextShipDate: true } });
  assert.deepEqual([after.availability, after.readyQty, after.nextShipDate], ["READY", 7, null]);
});
