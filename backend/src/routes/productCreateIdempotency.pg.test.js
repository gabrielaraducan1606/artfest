// src/routes/productCreateIdempotency.pg.test.js
//
// Idempotența creării de produs, activă IMPLICIT (fără PRODUCT_CREATE_IDEMPOTENCY), pe ruta REALĂ
// POST /api/vendors/store/:slug/products și PostgreSQL REAL (indexul unic din migrația 20261122120000):
//  - două cereri simultane cu aceeași cheie -> un singur produs, ambele răspund cu același produs;
//  - retrimiterea aceleiași operațiuni -> produsul deja creat (idempotentReplay), fără al doilea;
//  - aceeași cheie cu alte date -> 409 idempotency_key_reused, nimic creat;
//  - chei diferite cu date identice (duplicare intenționată / produse asemănătoare) -> produse separate;
//  - fără header (frontend vechi, adăugarea în masă din asistent) -> creare normală, ca înainte;
//  - editarea (PUT) și ștergerea (DELETE) nu sunt afectate; după ștergere, cheia veche -> 409 explicit;
//  - oprire de urgență PRODUCT_CREATE_IDEMPOTENCY=off -> comportamentul de dinainte.
// Autentificarea, verificarea URL-urilor de imagini și OpenAI sunt simulate; fără rețea.
//
// OPT-IN: rulează doar cu PRODUCT_IDEMPOTENCY_PG_URL spre o bază LOCALĂ de test (127.0.0.1 / localhost,
// numele conține „test”), cu migrațiile aplicate. Altfel se sare.
//
//   PRODUCT_IDEMPOTENCY_PG_URL=postgresql://postgres@127.0.0.1:55441/idem_test \
//   npm run test:backend:file -- src/routes/productCreateIdempotency.pg.test.js
import { test, mock, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";

const URL_ = process.env.PRODUCT_IDEMPOTENCY_PG_URL || "";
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
delete process.env.PRODUCT_CREATE_IDEMPOTENCY; // implicit: activă
delete process.env.PRODUCT_MODERATION_ASYNC; // moderarea asincronă rămâne oprită
const skip = safe ? false : "PRODUCT_IDEMPOTENCY_PG_URL lipsește sau nu e o bază locală de test";

const IMG = "https://pub.example.r2.dev/products/u-idem/a.jpg";
let server, baseUrl, prisma, slug, serviceId, userId;
const restores = [];

before(async () => {
  if (skip) return;
  ({ prisma } = await import("../db.js"));
  const { CATEGORIES_DETAILED } = await import("../constants/categories.js");
  globalThis.__idemCategory = CATEGORIES_DETAILED[0].key;
  globalThis.__idemNotice = (await import("../lib/gpsrNoticeVersions.js")).CURRENT_GPSR_NOTICE_VERSION;
  const user = await prisma.user.create({ data: { email: `idem-${randomUUID()}@example.com`, passwordHash: "x", firstName: "T", lastName: "T", role: "VENDOR" } });
  userId = user.id;
  const vendor = await prisma.vendor.create({ data: { userId, displayName: "Atelier idempotență", isActive: true } });
  const type = (await prisma.serviceType.findFirst({ where: { code: "products" } })) || (await prisma.serviceType.create({ data: { code: "products", name: "Produse" } }));
  serviceId = (await prisma.vendorService.create({ data: { vendorId: vendor.id, typeId: type.id, status: "ACTIVE", isActive: true } })).id;
  slug = `idem-test-${randomUUID().slice(0, 8)}`;
  await prisma.serviceProfile.create({ data: { serviceId, slug, displayName: "Atelier idempotență" } });

  restores.push(
    mock.module("../api/auth.js", {
      namedExports: {
        authRequired: (req, _res, next) => {
          req.user = { sub: userId, role: "VENDOR" };
          next();
        },
        optionalAuth: (_req, _res, next) => next(),
        enforceTokenVersion: (_req, _res, next) => next(),
        requireRole: () => (_req, _res, next) => next(),
        signToken: () => "token",
      },
    })
  );
  restores.push(mock.module("../middleware/vendorAccessRequired.js", { namedExports: { vendorAccessRequired: (_q, _s, next) => next() } }));
  restores.push(mock.module("../lib/openai.js", { namedExports: { openai: {} } }));
  const images = await import("../lib/productImageUrls.js?real");
  restores.push(mock.module("../lib/productImageUrls.js", { namedExports: { ...images, enforceVendorProductImageUrls: async () => true } }));

  const { default: express } = await import("express");
  const { default: router } = await import("./vendorProductRoutes.js");
  const app = express();
  app.use(express.json());
  app.use("/api", router);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  restores.forEach((r) => r.restore());
  if (prisma) await prisma.$disconnect();
});

const payload = (patch = {}) => ({
  title: "Cană pictată manual",
  description: "Cană din ceramică pictată manual.",
  price: 45,
  images: [IMG],
  category: globalThis.__idemCategory,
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
  gpsrConfirmation: { accepted: true, noticeVersion: globalThis.__idemNotice, source: "smart_listing" },
  ...patch,
});

async function call(method, path, body, headers = {}) {
  const silence = mock.method(console, "error", () => {});
  const info = mock.method(console, "info", () => {});
  const warn = mock.method(console, "warn", () => {});
  try {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  } finally {
    silence.mock.restore();
    info.mock.restore();
    warn.mock.restore();
  }
}
const create = (body, key) => call("POST", `/api/vendors/store/${slug}/products`, body, key ? { "Idempotency-Key": key } : {});
const key = () => `op_${randomUUID().replace(/-/g, "")}`;
const count = (title) => prisma.product.count({ where: { serviceId, title } });

test("două cereri simultane cu aceeași cheie -> un singur produs; ambele primesc același produs", { skip }, async () => {
  const k = key();
  const body = payload({ title: "Simultan A" });
  const [a, b] = await Promise.all([create(body, k), create(body, k)]);
  assert.ok([200, 201].includes(a.status) && [200, 201].includes(b.status), JSON.stringify([a, b]));
  assert.equal(a.body.id, b.body.id);
  assert.equal(await count("Simultan A"), 1);
  assert.equal(await prisma.productCreateRequest.count({ where: { idempotencyKey: k } }), 1);
});

test("retrimiterea aceleiași operațiuni -> produsul deja creat, fără al doilea", { skip }, async () => {
  const k = key();
  const first = await create(payload({ title: "Retrimis" }), k);
  const again = await create(payload({ title: "Retrimis" }), k);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(again.status, 200);
  assert.equal(again.body.idempotentReplay, true);
  assert.equal(again.body.id, first.body.id);
  assert.equal(await count("Retrimis"), 1);
});

test("aceeași cheie cu alte date -> 409, nimic creat", { skip }, async () => {
  const k = key();
  await create(payload({ title: "Cheie folosită" }), k);
  const other = await create(payload({ title: "Alt produs" }), k);
  assert.equal(other.status, 409);
  assert.equal(other.body.error, "idempotency_key_reused");
  assert.equal(await count("Alt produs"), 0);
});

test("chei diferite cu date identice (duplicare intenționată) -> produse separate", { skip }, async () => {
  const body = payload({ title: "Duplicat intenționat" });
  const a = await create(body, key());
  const b = await create(body, key());
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.notEqual(a.body.id, b.body.id);
  assert.equal(await count("Duplicat intenționat"), 2);
});

test("fără header (frontend vechi / adăugare în masă) -> creare normală, de fiecare dată", { skip }, async () => {
  const body = payload({ title: "Fără cheie" });
  const a = await create(body);
  const b = await create(body);
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.equal(await count("Fără cheie"), 2);
  assert.equal(await prisma.productCreateRequest.count({ where: { productId: { in: [a.body.id, b.body.id] } } }), 0);
});

test("editarea și ștergerea nu sunt afectate; cheia unui produs șters -> 409 explicit", { skip }, async () => {
  const k = key();
  const body = payload({ title: "De editat" });
  const created = await create(body, k);
  const put = await call("PUT", `/api/vendors/products/${created.body.id}`, { title: "Editat" });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal((await prisma.product.findUnique({ where: { id: created.body.id } })).title, "Editat");
  const del = await call("DELETE", `/api/vendors/products/${created.body.id}`);
  assert.equal(del.status, 200);
  assert.equal(await prisma.product.count({ where: { id: created.body.id } }), 0);
  // ON DELETE SET NULL: rândul cererii rămâne, fără produs
  assert.equal((await prisma.productCreateRequest.findFirst({ where: { idempotencyKey: k } })).productId, null);
  const replay = await create(body, k);
  assert.equal(replay.status, 409);
  assert.equal(replay.body.error, "idempotency_product_deleted");
});

test("oprire de urgență PRODUCT_CREATE_IDEMPOTENCY=off -> comportamentul de dinainte", { skip }, async () => {
  process.env.PRODUCT_CREATE_IDEMPOTENCY = "off";
  try {
    const k = key();
    const body = payload({ title: "Oprit" });
    await create(body, k);
    await create(body, k);
    assert.equal(await count("Oprit"), 2);
    assert.equal(await prisma.productCreateRequest.count({ where: { idempotencyKey: k } }), 0);
  } finally {
    delete process.env.PRODUCT_CREATE_IDEMPOTENCY;
  }
});
