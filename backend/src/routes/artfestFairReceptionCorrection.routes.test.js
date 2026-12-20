// Teste: „Corectează recepția” (Admin) - netrimise / deteriorate, parțial / integral, vândute, returnate,
// permisiuni, POS (scanare + căutare), istoric + anulare, idempotență, vizibilitatea vânzătorului și
// integritatea vânzărilor / deconturilor. Rutele reale; mock doar pe DB in-memory, auth pe header, R2, PDF.
//
// Rulare: npm run test:backend:file -- src/routes/artfestFairReceptionCorrection.routes.test.js

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:5";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test-secret";

import { test, mock, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";

import { createFakePrisma } from "../testkit/fakePrisma.js";

let fake;

mock.module("../db.js", {
  namedExports: { prisma: new Proxy({}, { get: (_t, key) => fake[key] }) },
});
mock.module("../api/auth.js", {
  namedExports: {
    authRequired(req, res, next) {
      const sub = req.headers["x-test-user"];
      if (!sub) return res.status(401).json({ error: "unauthorized" });
      req.user = { sub };
      next();
    },
  },
});
mock.module("../services/r2Storage.js", {
  namedExports: { buildPublicUrl: (key) => `https://cdn.test/${key}`, async uploadToR2() { return { url: "https://cdn.test/x.jpg" }; } },
});
mock.module("../lib/pdfBrowser.js", {
  namedExports: { async renderPdfWithSharedBrowser() { return Buffer.from("%PDF"); } },
});

const DAY = 24 * 60 * 60 * 1000;
let server;
let base;
let ctx;
let inventory;
let pos;

before(async () => {
  const adminRoutes = (await import("./adminArtfestFairRoutes.js")).default;
  const inventoryRoutes = (await import("./vendorArtfestFairInventoryRoutes.js")).default;
  inventory = await import("../services/artfestFairInventoryService.js");
  pos = await import("../services/artfestFairPosService.js");
  const app = express();
  app.use(express.json());
  app.use("/api/admin/artfest-fair", adminRoutes);
  app.use("/api/vendor/fair/inventory", inventoryRoutes);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

const A = "/api/admin/artfest-fair/inventory";
const RETURNS = "/api/admin/artfest-fair/returns";
let seq = 0;
const newKey = (p = "corr") => `${p}-key-${++seq}`;

async function call(method, path, { as = ctx.admin, body, key } = {}) {
  const headers = { "content-type": "application/json" };
  if (as) headers["x-test-user"] = as.id;
  if (key) headers["Idempotency-Key"] = key;
  const res = await fetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const row = (id = ctx.line.id) => fake.tables.artfestFairInventoryItem.find((l) => l.id === id);
const movements = (type, id = ctx.line.id) => fake.tables.artfestFairStockMovement.filter((m) => m.inventoryItemId === id && (!type || m.type === type));
const receive = (body, id = ctx.line.id) => call("POST", `${A}/${id}/receive`, { body, key: newKey("rcv") });
const correct = (body, { id = ctx.line.id, key = newKey(), as } = {}) => call("POST", `${A}/${id}/corrections`, { body, key, as });
const undo = (correctionId, { note = "Corecție greșită", key = newKey("undo"), id = ctx.line.id, as } = {}) =>
  call("POST", `${A}/${id}/corrections/${correctionId}/undo`, { body: { note }, key, as });
const sell = async (quantity) =>
  (await pos.createSale({ body: { lines: [{ inventoryItemId: ctx.line.id, quantity }], paymentMethod: "CASH" }, idempotencyKey: newKey("sale"), adminId: ctx.admin.id })).sale;
const qty = (r = row()) => ({ received: r.receivedQty, damaged: r.damagedQty, sold: r.soldQty, returned: r.returnedQty, available: r.availableQty });
const vendorItem = async (id = ctx.line.id) => {
  const res = await call("GET", "/api/vendor/fair/inventory", { as: ctx.v1 });
  return { item: res.body.items.find((i) => i.id === id), raw: JSON.stringify(res.body) };
};

// invariantul din baza de date (AFII_availableQty_formula_chk / nonneg), după fiecare operațiune
function assertInvariant(r = row()) {
  assert.equal(r.availableQty, r.receivedQty - r.soldQty - r.damagedQty - r.lostQty - r.returnedQty);
  for (const k of ["receivedQty", "soldQty", "damagedQty", "returnedQty", "availableQty"]) assert.ok(r[k] >= 0, k);
}

beforeEach(async () => {
  fake = createFakePrisma();
  const [admin, v1, v2] = fake.seed("user", [
    { email: "adm@t.ro", role: "ADMIN", firstName: "Ana", lastName: "Admin" },
    { email: "v1@t.ro", role: "VENDOR" },
    { email: "v2@t.ro", role: "VENDOR" },
  ]);
  const [vendor1] = fake.seed("vendor", [{ userId: v1.id, displayName: "Atelier Ana" }, { userId: v2.id, displayName: "Vendor 2" }]);
  const [s1] = fake.seed("vendorService", [{ vendorId: vendor1.id, title: "S1" }]);
  const [fair] = fake.seed("artfestFair", [
    { key: "CHRISTMAS_FAIR_BUZAU_2026", title: "Târg", salesOpen: true, commissionBps: 1000, inventoryDeadlineAt: new Date(Date.now() + 5 * DAY) },
  ]);
  const [registration] = fake.seed("artfestFairRegistration", [
    { fairId: fair.id, vendorId: vendor1.id, submittedByUserId: v1.id, status: "APPROVED", participationType: "PARTICIPARE_LA_DISTANTA" },
  ]);
  const [product] = fake.seed("product", [
    {
      serviceId: s1.id, title: "Glob pictat", images: [], priceCents: 3900, currency: "RON", isActive: true, isHidden: false, moderationStatus: "APPROVED",
      orderMode: "DIRECT", availability: "READY", readyQty: 50, optionsSchema: [], limitedEditionOf: null, limitedEditionNumber: null,
    },
  ]);
  const line = await inventory.addInventoryItem({ vendorId: vendor1.id, userId: v1.id, body: { productId: product.id, declaredQty: 10 } });
  await inventory.submitInventory({ vendorId: vendor1.id, userId: v1.id });
  ctx = { admin, v1, v2, vendor1, fair, registration, product, line };
});

/* ============================== permisiuni ============================== */

test("doar administratorul vede, corectează și anulează corecții", async () => {
  await receive({ receivedQty: 10 });
  const { body } = await correct({ quantity: 1, reason: "NOT_SENT" });
  const correctionId = body.corrections[0].id;
  for (const [as, status] of [[null, 401], [ctx.v1, 403], [ctx.v2, 403]]) {
    assert.equal((await call("GET", `${A}/${ctx.line.id}/corrections`, { as })).status, status);
    assert.equal((await correct({ quantity: 1, reason: "NOT_SENT" }, { as })).status, status);
    assert.equal((await undo(correctionId, { as })).status, status);
  }
  assert.equal((await call("POST", `/api/vendor/fair/inventory/${ctx.line.id}/corrections`, { as: ctx.v1, body: { quantity: 1, reason: "NOT_SENT" } })).status, 404);
  assert.equal(row().availableQty, 9);
});

test("validări: cantitate, motiv, linie nerecepționată, linie inexistentă, cheie lipsă", async () => {
  assert.equal((await correct({ quantity: 1, reason: "NOT_SENT" })).body.error, "not_correctable");
  await receive({ receivedQty: 10 });
  for (const quantity of [0, -1, 1.5, "abc", null, undefined]) assert.equal((await correct({ quantity, reason: "NOT_SENT" })).status, 400, String(quantity));
  for (const reason of [undefined, "", "LOST", "toString"]) assert.equal((await correct({ quantity: 1, reason })).status, 400, String(reason));
  assert.equal((await correct({ quantity: 1, reason: "NOT_SENT" }, { id: "nu-exista" })).status, 404);
  assert.equal((await call("POST", `${A}/${ctx.line.id}/corrections`, { body: { quantity: 1, reason: "NOT_SENT" } })).body.error, "idempotency_key_required");
  assert.equal((await correct({ quantity: 11, reason: "NOT_SENT" })).body.error, "insufficient_available");
  assert.deepEqual(qty(), { received: 10, damaged: 0, sold: 0, returned: 0, available: 10 });
});

/* ============================== netrimise ============================== */

test("netrimis parțial: scade recepția și stocul; recepția inițială și stocul online rămân neatinse", async () => {
  await receive({ receivedQty: 10 });
  const online = { ...fake.tables.product[0] };
  const initial = { ...movements("RECEIVED")[0] };
  const res = await correct({ quantity: 3, reason: "NOT_SENT", note: "lipsă din colet" });
  assert.equal(res.status, 200);
  assert.deepEqual(qty(), { received: 7, damaged: 0, sold: 0, returned: 0, available: 7 });
  assertInvariant();
  assert.equal(res.body.item.notSentQty, 3);
  assert.equal(res.body.item.fullyNotSent, false);
  assert.equal(res.body.item.difference.delta, -3);
  assert.deepEqual(movements("RECEIVED"), [initial]);
  assert.equal(movements("ADJUSTMENT_OUT")[0].quantity, 3);
  assert.deepEqual(fake.tables.product[0], online);
  assert.equal(row().declaredQty, 10);
});

test("netrimis integral: linia rămâne în inventar, nu mai e recepționată și nu se mai vinde", async () => {
  await receive({ receivedQty: 10 });
  const res = await correct({ quantity: 10, reason: "NOT_SENT" });
  assert.equal(res.body.item.fullyNotSent, true);
  assert.equal(res.body.correctableQty, 0);
  assert.deepEqual(qty(), { received: 0, damaged: 0, sold: 0, returned: 0, available: 0 });
  assert.ok(row());

  const received = await call("GET", `${A}?filter=received`);
  assert.equal(received.body.items.length, 0);
  assert.equal(received.body.counts.corrected, 1);
  assert.equal((await call("GET", `${A}?filter=corrected`)).body.items[0].notSentQty, 10);
  assert.equal((await call("GET", `${A}?filter=discrepancy`)).body.items.length, 1);

  const { item } = await vendorItem();
  assert.equal(item.situation, "NOT_SENT");
  // nu poate pleca într-un retur: nu există fizic
  assert.equal((await call("GET", `${RETURNS}/candidates?registrationId=${ctx.registration.id}`)).body.items.length, 0);
});

test("recepție inițială parțială, apoi corecție: refuzatele rămân separate", async () => {
  await receive({ receivedQty: 6, rejectedQty: 2, rejectedReason: "spart la sosire" });
  await correct({ quantity: 2, reason: "NOT_SENT" });
  assert.deepEqual(qty(), { received: 4, damaged: 0, sold: 0, returned: 0, available: 4 });
  assert.equal(row().rejectedQty, 2);
  assert.equal((await correct({ quantity: 5, reason: "NOT_SENT" })).status, 409);
});

/* ============================== deteriorate ============================== */

test("deteriorat: rămâne recepționat, iese din stocul de vânzare și se poate returna fizic", async () => {
  await receive({ receivedQty: 10 });
  const res = await correct({ quantity: 10, reason: "DAMAGED", note: "cutie udă" });
  assert.deepEqual(qty(), { received: 10, damaged: 10, sold: 0, returned: 0, available: 0 });
  assert.equal(res.body.item.fullyNotSent, false);
  const correctionId = res.body.corrections[0].id;

  const candidates = await call("GET", `${RETURNS}/candidates?registrationId=${ctx.registration.id}`);
  assert.equal(candidates.body.items[0].maxDamaged, 10);
  assert.equal(candidates.body.items[0].maxFromStock, 0);

  // returul se creează direct (motivul „după târg” cere târg încheiat): aici anulăm participarea
  row().saleBlockedAt = null;
  fake.tables.artfestFairRegistration[0].status = "CANCELLED";
  const created = await call("POST", RETURNS, {
    body: { registrationId: ctx.registration.id, reason: "PARTICIPATION_CANCELLED", method: "PICKUP", lines: [{ inventoryItemId: ctx.line.id, qtyDamaged: 4 }] },
  });
  assert.equal(created.status < 300, true, JSON.stringify(created.body));
  assert.equal((await undo(correctionId)).body.error, "damaged_already_returned"); // prinse în returul în pregătire
  const shipped = await call("POST", `${RETURNS}/${created.body.item.id}/ship`, { body: {}, key: newKey("ship") });
  assert.equal(shipped.status, 200, JSON.stringify(shipped.body));
  assert.equal(row().damagedReturnedQty, 4);
  assert.equal(movements("DAMAGED_RETURNED_TO_VENDOR")[0].quantity, 4);
  // expediate: corecția de 10 nu se mai poate anula
  assert.equal((await undo(correctionId)).body.error, "damaged_already_returned");
  assert.equal(row().availableQty, 0);
});

test("„Marchează deteriorat” intră în același istoric și se poate anula", async () => {
  await receive({ receivedQty: 10 });
  await call("POST", `${A}/${ctx.line.id}/damage`, { body: { quantity: 2, reason: "căzut de pe raft" }, key: newKey("dmg") });
  const { body } = await call("GET", `${A}/${ctx.line.id}/corrections`);
  assert.equal(body.corrections[0].reason, "DAMAGED");
  assert.equal(body.corrections[0].note, "căzut de pe raft");
  assert.equal((await vendorItem()).item.reception.damages.length, 1);
  assert.equal((await undo(body.corrections[0].id)).status, 200);
  assert.deepEqual(qty(), { received: 10, damaged: 0, sold: 0, returned: 0, available: 10 });
  assert.equal((await vendorItem()).item.reception.damages.length, 0);
});

/* ============================== vândute / returnate ============================== */

test("produs parțial vândut: doar restul se corectează; vânzarea și sumele rămân identice", async () => {
  await receive({ receivedQty: 10 });
  const sale = await sell(4);
  const tables = ["artfestFairSale", "artfestFairSaleLine", "artfestFairSettlement", "artfestFairSettlementEntry"];
  const vendorId = ctx.vendor1.id;
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Bucharest" }).format(new Date());
  const settlement = await call("POST", "/api/admin/artfest-fair/settlements", { body: { vendorId, periodFrom: today, periodTo: today } });
  assert.equal(settlement.status < 300, true, JSON.stringify(settlement.body));
  assert.equal(fake.tables.artfestFairSettlementEntry.length, 1);
  const snapshot = () => JSON.stringify(tables.map((t) => fake.tables[t]));
  const price = () => [row().priceSnapshotCents, row().finalPriceCents, fake.tables.product[0].priceCents];
  const before = snapshot();
  const pricesBefore = price();

  assert.equal((await correct({ quantity: 7, reason: "NOT_SENT" })).status, 409);
  await correct({ quantity: 2, reason: "NOT_SENT" });
  const last = await correct({ quantity: 4, reason: "DAMAGED" });
  assert.deepEqual(qty(), { received: 8, damaged: 4, sold: 4, returned: 0, available: 0 });
  await undo(last.body.corrections[0].id);
  assertInvariant();

  assert.equal(snapshot(), before);
  assert.deepEqual(price(), pricesBefore);
  assert.deepEqual((await pos.getSale({ id: sale.id })).sale ?? (await pos.getSale({ id: sale.id })), sale);
  const recalculated = await call("POST", `/api/admin/artfest-fair/settlements/preview`, { body: { vendorId, periodFrom: today, periodTo: today } });
  assert.equal(recalculated.status, 200);
  assert.equal(movements("SOLD").length, 1);
});

test("produse deja returnate vendorului sau prinse într-un retur în pregătire: nu se corectează", async () => {
  await receive({ receivedQty: 10 });
  fake.tables.artfestFairRegistration[0].status = "CANCELLED";
  const create = (qtyFromStock) =>
    call("POST", RETURNS, {
      body: { registrationId: ctx.registration.id, reason: "PARTICIPATION_CANCELLED", method: "PICKUP", lines: [{ inventoryItemId: ctx.line.id, qtyFromStock }] },
    });
  const first = await create(6);
  assert.equal(first.status < 300, true, JSON.stringify(first.body));
  const held = await correct({ quantity: 5, reason: "NOT_SENT" });
  assert.equal(held.body.error, "insufficient_available");
  assert.match(held.body.message, /retur în pregătire/);

  await call("POST", `${RETURNS}/${first.body.item.id}/ship`, { body: {}, key: newKey("ship") });
  assert.deepEqual(qty(), { received: 10, damaged: 0, sold: 0, returned: 6, available: 4 });
  assert.equal((await correct({ quantity: 5, reason: "DAMAGED" })).status, 409);
  assert.equal((await correct({ quantity: 4, reason: "DAMAGED" })).status, 200);
  assertInvariant();

  row().status = "CLOSED";
  assert.equal((await correct({ quantity: 1, reason: "NOT_SENT" })).body.error, "not_correctable");
});

/* ============================== POS ============================== */

test("POS: scanarea, căutarea și vânzarea folosesc imediat stocul corectat", async () => {
  await receive({ receivedQty: 3 });
  const scan = async () => (await call("GET", `/api/admin/artfest-fair/pos/scan?barcode=${row().barcode}`)).body.item;
  const search = async () => (await call("GET", "/api/admin/artfest-fair/pos/search?q=glob")).body.items[0];
  assert.equal((await scan()).availableQty, 3);

  await correct({ quantity: 1, reason: "NOT_SENT" });
  await correct({ quantity: 1, reason: "DAMAGED" });
  for (const found of [await scan(), await search()]) {
    assert.equal(found.availableQty, 1);
    assert.equal(found.sellable, true);
  }
  await assert.rejects(sell(2), (e) => e.code === "cart_not_sellable" || /nu pot fi vândute/.test(e.message));

  const last = await correct({ quantity: 1, reason: "DAMAGED" });
  for (const found of [await scan(), await search()]) {
    assert.equal(found.availableQty, 0);
    assert.equal(found.sellable, false);
  }
  await assert.rejects(sell(1));
  assert.equal(fake.tables.artfestFairSale.length, 0);

  await undo(last.body.corrections[0].id);
  assert.equal((await scan()).sellable, true);
  await sell(1);
  assertInvariant();
});

/* ============================== idempotență + concurență ============================== */

test("dublu click: aceeași cheie => o singură corecție", async () => {
  await receive({ receivedQty: 10 });
  const key = newKey();
  const results = await Promise.all([1, 2, 3].map(() => correct({ quantity: 2, reason: "NOT_SENT" }, { key })));
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
  assert.equal(results.filter((r) => r.body.replayed).length, 2);
  assert.equal(row().availableQty, 8);
  assert.equal(movements("ADJUSTMENT_OUT").length, 1);
});

test("doi administratori corectează aceeași lipsă: al doilea e refuzat; o vânzare între timp nu blochează", async () => {
  await receive({ receivedQty: 10 });
  const seen = { expectedReceivedQty: 10, expectedDamagedQty: 0 };
  await sell(1);
  assert.equal((await correct({ quantity: 2, reason: "NOT_SENT", ...seen })).status, 200);
  const stale = await correct({ quantity: 2, reason: "NOT_SENT", ...seen });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, "correction_stale");
  assert.deepEqual(qty(), { received: 8, damaged: 0, sold: 1, returned: 0, available: 7 });
});

test("corecție simultană cu o vânzare a ultimei bucăți: reușește una singură", async () => {
  await receive({ receivedQty: 1 });
  const [sale, correction] = await Promise.allSettled([sell(1), correct({ quantity: 1, reason: "NOT_SENT" })]);
  const saleOk = sale.status === "fulfilled";
  assert.notEqual(saleOk, correction.value.status === 200);
  assert.equal(row().availableQty, 0);
  assertInvariant();
});

/* ============================== istoric + anulare ============================== */

test("istoric: autor, dată, înainte / după, motiv, observații; anularea e auditată și se face o singură dată", async () => {
  await receive({ receivedQty: 10 });
  const first = await correct({ quantity: 3, reason: "NOT_SENT", note: "numărat greșit" });
  const id = first.body.corrections[0].id;
  assert.equal((await undo(id, { note: "" })).body.error, "undo_reason_required");

  const key = newKey("undo");
  assert.equal((await undo(id, { key })).status, 200);
  assert.equal((await undo(id, { key })).body.replayed, true);
  assert.equal((await undo(id)).body.error, "correction_already_undone");
  assert.equal((await undo("inexistent")).status, 404);
  assert.deepEqual(qty(), { received: 10, damaged: 0, sold: 0, returned: 0, available: 10 });

  const { body } = await call("GET", `${A}/${ctx.line.id}/corrections`);
  assert.equal(body.corrections.length, 1);
  const [entry] = body.corrections;
  assert.equal(entry.actorName, "Ana Admin");
  assert.ok(entry.createdAt);
  assert.equal(entry.reason, "NOT_SENT");
  assert.equal(entry.quantity, 3);
  assert.equal(entry.note, "numărat greșit");
  assert.deepEqual(entry.before, { receivedQty: 10, damagedQty: 0, availableQty: 10 });
  assert.deepEqual(entry.after, { receivedQty: 7, damagedQty: 0, availableQty: 7 });
  assert.equal(entry.undone.actorName, "Ana Admin");
  assert.equal(entry.undone.note, "Corecție greșită");
  assert.equal(entry.canUndo, false);
  assert.equal(body.item.notSentQty, 0);
  assert.deepEqual(movements().map((m) => m.type), ["RECEIVED", "ADJUSTMENT_OUT", "ADJUSTMENT_IN"]);
});

/* ============================== vânzătorul ============================== */

test("vânzătorul vede cantitățile și motivul corecției, fără observații interne sau administrator", async () => {
  await receive({ receivedQty: 10 });
  await correct({ quantity: 2, reason: "NOT_SENT", note: "suspiciune internă" });
  await correct({ quantity: 1, reason: "DAMAGED", note: "detaliu intern" });
  const { item, raw } = await vendorItem();
  assert.equal(item.reception.receivedQty, 8);
  assert.equal(item.reception.notSentQty, 2);
  assert.equal(item.reception.damagedQty, 1);
  assert.equal(item.availableQty, 7);
  assert.deepEqual(
    item.reception.corrections.map((c) => [c.reasonLabel, c.quantity]),
    [["Produs netrimis de vânzător", 2], ["Produs deteriorat", 1]]
  );
  assert.ok(item.reception.messages.includes("2 produse au fost marcate ca netrimise la verificarea recepției."));
  assert.ok(item.reception.messages.includes("1 produs a fost marcat deteriorat."));
  assert.equal(/intern|Ana Admin|adm@t\.ro/.test(raw), false);
});

test("recepțiile existente, fără corecții, se afișează ca înainte", async () => {
  await receive({ receivedQty: 8 });
  const { body } = await call("GET", `${A}/${ctx.line.id}/corrections`);
  assert.deepEqual(body.corrections, []);
  assert.equal(body.correctableQty, 8);
  assert.equal(body.item.notSentQty, 0);
  const { item } = await vendorItem();
  assert.equal(item.reception.notSentQty, 0);
  assert.equal(item.situation, "AT_ARTFEST");
});
