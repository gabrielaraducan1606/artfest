// src/routes/adminProductEdit.pg.test.js
//
// Editorul de produs din Admin (formularul compact) pe rutele REALE și PostgreSQL REAL:
// payload-ul e construit cu funcțiile formularului (productToAdminForm + buildAdminProductPatch),
// apoi PATCH /api/admin/products/:id, redeschidere (GET Admin) și citire din interfața
// furnizorului (GET /api/vendors/products/:id). La fiecare pas: se schimbă DOAR câmpul editat.
//  - fotografii: imaginea principală / ordinea / eliminarea uneia;
//  - categorii suplimentare adăugate / eliminate;
//  - variante și personalizare modificate;
//  - câmp vechi („informații suplimentare”) modificat, celelalte păstrate;
//  - simularea clientului prin ruta Admin;
//  - permisiuni: furnizorul nu poate folosi rutele Admin (403).
// Autentificarea e simulată (utilizatorul vine din antetul x-test-user); OpenAI simulat; fără rețea.
//
// OPT-IN: rulează doar cu ADMIN_PRODUCT_EDIT_PG_URL spre o bază LOCALĂ de test (127.0.0.1 / localhost,
// numele conține „test”), cu migrațiile aplicate. Altfel se sare.
//
//   ADMIN_PRODUCT_EDIT_PG_URL=postgresql://postgres@127.0.0.1:55441/idem_test \
//   npm run test:backend:file -- src/routes/adminProductEdit.pg.test.js
import { test, mock, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";

const URL_ = process.env.ADMIN_PRODUCT_EDIT_PG_URL || "";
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
const skip = safe ? false : "ADMIN_PRODUCT_EDIT_PG_URL lipsește sau nu e o bază locală de test";

const IMGS = ["https://pub.example.r2.dev/products/u/a.jpg", "https://pub.example.r2.dev/products/u/b.jpg", "https://pub.example.r2.dev/products/u/c.jpg"];
let server, baseUrl, prisma, form, productId, admin, vendorUser;
const restores = [];

before(async () => {
  if (skip) return;
  ({ prisma } = await import("../db.js"));
  form = await import("../../../frontend/src/pages/Admin/AdminDesktop/tabs/adminProductEditForm.js");
  const { CATEGORIES_DETAILED } = await import("../constants/categories.js");
  const [cat1, cat2, cat3] = CATEGORIES_DETAILED.map((c) => c.key).filter((k) => k !== "cadouri");

  admin = await prisma.user.create({ data: { email: `adm-${randomUUID()}@example.com`, passwordHash: "x", firstName: "A", lastName: "A", role: "ADMIN" } });
  vendorUser = await prisma.user.create({ data: { email: `ven-${randomUUID()}@example.com`, passwordHash: "x", firstName: "V", lastName: "V", role: "VENDOR" } });
  const vendor = await prisma.vendor.create({ data: { userId: vendorUser.id, displayName: "Atelier Admin edit", isActive: true } });
  const type = (await prisma.serviceType.findFirst({ where: { code: "products" } })) || (await prisma.serviceType.create({ data: { code: "products", name: "Produse" } }));
  const service = await prisma.vendorService.create({ data: { vendorId: vendor.id, typeId: type.id, status: "ACTIVE", isActive: true } });
  await prisma.serviceProfile.create({ data: { serviceId: service.id, slug: `adm-edit-${randomUUID().slice(0, 8)}`, displayName: "Atelier Admin edit" } });
  const product = await prisma.product.create({
    data: {
      serviceId: service.id,
      title: "Cană pictată",
      description: "Cană din ceramică.",
      priceCents: 4500,
      images: IMGS,
      category: cat1,
      orderMode: "OPTIONS",
      optionsSchema: [{ key: "marime", label: "Mărime", type: "select", required: true, options: ["Mică", "Mare"] }],
      customSchema: [{ key: "nume", label: "Nume", type: "text", required: false }],
      availability: "READY",
      readyQty: 4,
      materialMain: "lut",
      dimensions: "10 cm",
      careInstructions: "Spălare manuală",
      moderationStatus: "APPROVED",
      additionalCategories: { create: [{ category: cat2 }] },
    },
  });
  productId = product.id;
  globalThis.__adminEditCats = { cat1, cat2, cat3 };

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
  const { default: adminProducts } = await import("./adminProducts.js");
  const { default: adminEdit } = await import("./adminProductEditRoutes.js");
  const { default: vendorProducts } = await import("./vendorProductRoutes.js");
  const app = express();
  app.use(express.json());
  app.use("/api/admin", adminProducts);
  app.use("/api/admin", adminEdit);
  app.use("/api", vendorProducts);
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
const openAdmin = async () => form.productToAdminForm((await call("GET", `/api/admin/products/${productId}`, undefined, asAdmin())).body);

// câmpurile urmărite: după fiecare salvare se schimbă DOAR cele așteptate
const TRACK = ["title", "description", "images", "category", "additionalCategories", "optionsSchema", "customSchema", "orderMode", "availability", "readyQty", "materialMain", "dimensions", "careInstructions", "color", "isActive", "isHidden"];
const snap = (f) => Object.fromEntries(TRACK.map((k) => [k, JSON.stringify(f[k] ?? null)]));

async function saveStep(mutate, expectChanged) {
  const initial = await openAdmin();
  const edited = mutate(structuredClone(initial));
  const payload = form.buildAdminProductPatch(initial, edited);
  assert.equal(form.validateAdminProductForm(edited, payload), "");
  assert.deepEqual(Object.keys(payload).sort(), [...expectChanged].sort(), "payload doar cu câmpurile schimbate");
  const res = await call("PATCH", `/api/admin/products/${productId}`, payload, asAdmin());
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const reopened = await openAdmin();
  const a = snap(initial);
  const b = snap(reopened);
  const changed = Object.keys(a).filter((k) => a[k] !== b[k]);
  assert.deepEqual(changed.sort(), [...expectChanged].sort(), "redeschis: s-au schimbat doar câmpurile editate");
  return reopened;
}

test("Admin: imaginea principală, ordinea și eliminarea unei fotografii", { skip }, async () => {
  let f = await saveStep((x) => ({ ...x, images: form.setMainImage(x.images, 2) }), ["images"]);
  assert.deepEqual(f.images, [IMGS[2], IMGS[0], IMGS[1]]);
  f = await saveStep((x) => ({ ...x, images: form.removeImage(x.images, 2) }), ["images"]);
  assert.deepEqual(f.images, [IMGS[2], IMGS[0]]);
});

test("Admin: categorii suplimentare adăugate și eliminate", { skip }, async () => {
  const { cat2, cat3 } = globalThis.__adminEditCats;
  let f = await saveStep((x) => ({ ...x, additionalCategories: [cat2, cat3] }), ["additionalCategories"]);
  assert.deepEqual([...f.additionalCategories].sort(), [cat2, cat3].sort());
  f = await saveStep((x) => ({ ...x, additionalCategories: [cat3] }), ["additionalCategories"]);
  assert.deepEqual(f.additionalCategories, [cat3]);
});

test("Admin: variante și personalizare modificate (restul neatins)", { skip }, async () => {
  let f = await saveStep(
    (x) => ({ ...x, optionsSchema: x.optionsSchema.map((o) => ({ ...o, options: [...o.options, "Medie"] })) }),
    ["optionsSchema"]
  );
  assert.deepEqual(f.optionsSchema[0].options, ["Mică", "Mare", "Medie"]);
  f = await saveStep((x) => ({ ...x, customSchema: [...x.customSchema, { key: "data", label: "Data", type: "date", required: true }] }), ["customSchema"]);
  assert.equal(f.customSchema.length, 2);
});

test("Admin: câmp vechi modificat; celelalte informații suplimentare păstrate", { skip }, async () => {
  const f = await saveStep((x) => ({ ...x, dimensions: "12 cm" }), ["dimensions"]);
  assert.equal(f.dimensions, "12 cm");
  assert.equal(f.materialMain, "lut");
  assert.equal(f.careInstructions, "Spălare manuală");
  assert.equal(form.countFilledExtraFields(f), 3);
});

test("sincronizare: furnizorul vede exact ce a salvat Adminul", { skip }, async () => {
  const adminView = await openAdmin();
  const vendor = await call("GET", `/api/vendors/products/${productId}`, undefined, asVendor());
  assert.equal(vendor.status, 200, JSON.stringify(vendor.body));
  const v = vendor.body;
  assert.deepEqual(v.images, adminView.images);
  assert.equal(v.dimensions, adminView.dimensions);
  assert.deepEqual(v.optionsSchema, adminView.optionsSchema);
  assert.deepEqual(v.customSchema, adminView.customSchema);
  const vendorCats = (v.additionalCategories || []).map((c) => (typeof c === "string" ? c : c.category));
  assert.deepEqual(vendorCats.sort(), [...adminView.additionalCategories].sort());
});

test("simularea clientului prin ruta Admin funcționează cu configurația din formular", { skip }, async () => {
  const f = await openAdmin();
  const res = await call("POST", `/api/admin/products/${productId}/order-simulation`, { draft: f, choice: {} }, asAdmin());
  assert.equal(res.status, 200, JSON.stringify(res.body));
});

test("permisiuni: furnizorul nu poate citi sau salva prin rutele Admin", { skip }, async () => {
  const get = await call("GET", `/api/admin/products/${productId}`, undefined, asVendor());
  const patch = await call("PATCH", `/api/admin/products/${productId}`, { title: "Furnizor" }, asVendor());
  assert.equal(get.status, 403);
  assert.equal(patch.status, 403);
  assert.notEqual((await prisma.product.findUnique({ where: { id: productId } })).title, "Furnizor");
});
