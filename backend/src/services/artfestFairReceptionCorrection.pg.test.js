// Test de integrare OPT-IN pe un PostgreSQL LOCAL de test (NICIODATĂ DEV / producție): „Corectează recepția”
// cu lock-urile, CHECK-urile și filtrele JSON reale. Acoperă corecția simultană cu vânzarea din POS, cu o
// altă corecție și dubla anulare. Fără rețea, fără email.
//
// Rulare:
//   CADOU_PG_URL=postgresql://postgres@127.0.0.1:<port>/<db_test> node --test --test-concurrency=1 src/services/artfestFairReceptionCorrection.pg.test.js
// Testul ȘTERGE datele târgului din baza indicată; refuză orice URL care nu e local.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";

const PG_URL = process.env.CADOU_PG_URL || "";
const isLocal = /^postgres(ql)?:\/\/[^@]*@(127\.0\.0\.1|localhost):\d+\//.test(PG_URL);
const skip = !PG_URL ? "CADOU_PG_URL nesetat (test opt-in)" : !isLocal ? "CADOU_PG_URL trebuie să fie o bază LOCALĂ de test" : false;

let prisma, svc, pos, reception, returns, settlements, inventory, stock;
const ids = {};
const realFetch = globalThis.fetch;
let seq = 0;
const key = (p) => `${p}-${Date.now()}-${++seq}`;

const AF_ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWX";
const afCode = (n) => {
  let s = "";
  for (let i = 0; i < 8; i++) {
    s = AF_ALPHABET[n % AF_ALPHABET.length] + s;
    n = Math.floor(n / AF_ALPHABET.length);
  }
  return `AF${s}`;
};

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = PG_URL;
  process.env.DIRECT_URL = PG_URL;
  process.env.RESEND_API_KEY = "";
  globalThis.fetch = async (url) => {
    throw new Error(`rețea blocată în test: ${String(url)}`);
  };
  ({ prisma } = await import("../db.js"));
  svc = await import("./artfestFairReceptionCorrectionService.js");
  pos = await import("./artfestFairPosService.js");
  reception = await import("./artfestFairReceptionService.js");
  returns = await import("./artfestFairReturnService.js");
  settlements = await import("./artfestFairSettlementService.js");
  inventory = await import("./artfestFairInventoryService.js");
  stock = await import("./inventory/inventoryService.js");
  const { ARTFEST_FAIR_KEY } = await import("../config/artfestFair.js");
  await prisma.$executeRawUnsafe(`TRUNCATE "ArtfestFair" CASCADE`);
  const stamp = Date.now();
  ids.admin = (await prisma.user.create({ data: { email: `admin-c-${stamp}@test.invalid`, role: "ADMIN" } })).id;
  const vUser = await prisma.user.create({ data: { email: `vendor-c-${stamp}@test.invalid`, role: "VENDOR" } });
  const vendor = await prisma.vendor.create({ data: { displayName: "Atelier Corecții", delivery: [], userId: vUser.id } });
  const fair = await prisma.artfestFair.create({
    data: { key: ARTFEST_FAIR_KEY, title: "Târg", city: "Buzău", endsAt: new Date(Date.now() + 10 * 864e5), salesOpen: true, commissionBps: 1000 },
  });
  const reg = await prisma.artfestFairRegistration.create({
    data: { fairId: fair.id, vendorId: vendor.id, submittedByUserId: vUser.id, participationType: "PARTICIPARE_FIZICA", contactName: "X", contactPhone: "0700000000", contactEmail: "x@test.invalid", termsAcceptedAt: new Date(), status: "APPROVED" },
  });
  Object.assign(ids, { fair: fair.id, reg: reg.id, vendor: vendor.id, vUser: vUser.id });
  const type = await prisma.serviceType.create({ data: { code: `products-c-${stamp}`, name: "Produse" } });
  ids.service = (await prisma.vendorService.create({ data: { vendorId: vendor.id, typeId: type.id, title: "Atelier" } })).id;
  ids.line = (qty) =>
    prisma.artfestFairInventoryItem
      .create({
        data: {
          fairId: fair.id, registrationId: reg.id, vendorId: vendor.id, variantKey: `manual:${key("v")}`, titleSnapshot: "Glob", priceSnapshotCents: 1000,
          barcode: afCode(900000 + ++seq), declaredQty: qty, status: "RECEIVED", receivedAt: new Date(), receivedQty: qty, availableQty: qty,
        },
      })
      .then((x) => x.id);
});

after(async () => {
  globalThis.fetch = realFetch;
  if (prisma) await prisma.$disconnect();
});

const row = (id) => prisma.artfestFairInventoryItem.findUnique({ where: { id } });
const correct = (id, quantity, reason, extra = {}) => svc.correctReception({ id, body: { quantity, reason, ...extra }, idempotencyKey: key("corr"), adminId: ids.admin });
const sell = (id, quantity) => pos.createSale({ body: { lines: [{ inventoryItemId: id, quantity }], paymentMethod: "CASH" }, idempotencyKey: key("sale"), adminId: ids.admin });

/* ---- produs din magazin, rezervat pentru târg ca la trimiterea inventarului ---- */

async function productLine({ declared = 5, received = declared, online = 3, unique = false, untracked = false, mode } = {}) {
  const forced = { availability: "SOLD_OUT", readyQty: untracked ? null : 0 };
  const product = await prisma.product.create({
    data: {
      serviceId: ids.service, title: "Glob pictat", priceCents: 1000, images: [], moderationStatus: "APPROVED",
      ...(unique ? forced : { availability: online > 0 ? "READY" : "SOLD_OUT", readyQty: online }),
    },
  });
  const line = await prisma.artfestFairInventoryItem.create({
    data: {
      fairId: ids.fair, registrationId: ids.reg, vendorId: ids.vendor, productId: product.id, variantKey: "default", titleSnapshot: "Glob pictat", priceSnapshotCents: 1000,
      barcode: afCode(800000 + ++seq), declaredQty: declared, status: "RECEIVED", receivedAt: new Date(), receivedQty: received, availableQty: received,
      isUnique: unique, onlineReservedAt: new Date(),
      ...(unique
        ? { onlineReservationMode: "FORCED_UNAVAILABLE", onlinePrevAvailability: "READY", onlinePrevReadyQty: untracked ? null : 1 }
        : mode === "NONE"
          ? {}
          : { onlineReservationMode: "TRANSFERRED", onlineReservedQty: declared }),
    },
  });
  return { id: line.id, productId: product.id };
}
const product = (id) => prisma.product.findUnique({ where: { id }, select: { readyQty: true, availability: true } });
const restock = (id, quantity, extra = {}) => correct(id, quantity, "NOT_SENT", { restockOnline: true, ...extra });
const undo = (id, correctionId) => svc.undoReceptionCorrection({ id, correctionId, body: { note: "s-au găsit" }, idempotencyKey: key("undo"), adminId: ids.admin });
const buyOnline = (productId, qty) => prisma.$transaction((tx) => stock.reserveOrderStock(tx, [{ productId, qty }]));
const code = (c) => (e) => e.code === c || assert.fail(`${e.code}: ${e.message}`);

async function reserve(lineId, quantity) {
  const n = ++seq;
  return prisma.artfestFairReservation.create({
    data: {
      fairId: ids.fair, number: n, reference: `R-${n}`, status: "CONFIRMED", paymentMethod: "CASH_ON_PICKUP", pickupDate: new Date(), productsListCents: 1000 * quantity,
      totalCents: 1000 * quantity, idempotencyKey: key("res"), requestHash: "x", contentHash: "x",
      lines: { create: { inventoryItemId: lineId, titleSnapshot: "Glob", quantity, unitListCents: 1000, lineListCents: 1000 * quantity, lineTotalCents: 1000 * quantity } },
    },
  });
}

test("online: debifat implicit; bifat readaugă exact cantitatea, cu istoric; reluarea cererii nu dublează", { skip }, async () => {
  const p = await productLine({ declared: 5, online: 3 });
  await correct(p.id, 1, "NOT_SENT");
  assert.equal((await product(p.productId)).readyQty, 3);
  const k = key("same");
  const send = () => svc.correctReception({ id: p.id, body: { quantity: 2, reason: "NOT_SENT", restockOnline: true }, idempotencyKey: k, adminId: ids.admin });
  const res = await send();
  assert.equal((await send()).replayed, true);
  assert.deepEqual(await product(p.productId), { readyQty: 5, availability: "READY" });
  assert.equal((await row(p.id)).onlineReleasedQty, 2);
  const entry = res.corrections.find((c) => c.onlineRestock);
  assert.equal(entry.onlineRestock.qty, 2);
  assert.deepEqual([entry.onlineRestock.before.readyQty, entry.onlineRestock.after.readyQty], [3, 5]);
  const events = await prisma.artfestFairInventoryEvent.findMany({ where: { inventoryItemId: p.id, type: "ONLINE_STOCK_RELEASED" } });
  assert.equal(events.length, 1);
});

test("online: produs epuizat online redevine disponibil; deteriorate, manuale, la comandă, stoc pe variante => refuz fără scriere", { skip }, async () => {
  const soldOut = await productLine({ online: 0 });
  await restock(soldOut.id, 1);
  assert.deepEqual(await product(soldOut.productId), { readyQty: 1, availability: "READY" });

  const damaged = await productLine();
  await assert.rejects(correct(damaged.id, 1, "DAMAGED", { restockOnline: true }), (e) => e.status === 400 && Boolean(e.fields.restockOnline));
  const manual = await ids.line(3);
  const none = await productLine({ mode: "NONE" });
  const variant = await productLine();
  await prisma.product.update({ where: { id: variant.productId }, data: { stockScope: "VARIANT" } });
  for (const id of [manual, none.id, variant.id]) {
    const info = await svc.getReceptionCorrections({ id });
    assert.equal(info.onlineRestock.available, false);
    assert.ok(info.onlineRestock.message);
    const before = await row(id);
    await assert.rejects(restock(id, 1), code("online_restock_unavailable"));
    assert.deepEqual(await row(id), before);
    await correct(id, 1, "NOT_SENT"); // fără bifă, corecția merge
  }
  assert.equal((await product(variant.productId)).readyQty, 3);
});

test("online: bucățile trimise peste cele declarate nu au fost scăzute, deci nu revin online", { skip }, async () => {
  const p = await productLine({ declared: 5, received: 7, online: 3 });
  await assert.rejects(restock(p.id, 2), code("online_restock_unavailable"));
  const res = await restock(p.id, 3);
  assert.equal(res.corrections[0].onlineRestock.qty, 1);
  assert.equal((await product(p.productId)).readyQty, 4);
});

test("online: anularea retrage bucățile; dacă au fost comandate între timp, refuz integral", { skip }, async () => {
  const p = await productLine({ declared: 5, online: 0 });
  const first = await restock(p.id, 2);
  await undo(p.id, first.corrections[0].id);
  assert.deepEqual(await product(p.productId), { readyQty: 0, availability: "SOLD_OUT" });
  let r = await row(p.id);
  assert.deepEqual([r.receivedQty, r.availableQty, r.onlineReleasedQty, r.onlineReleasedAt], [5, 5, 0, null]);

  const second = await restock(p.id, 2);
  const correctionId = second.corrections.find((c) => !c.undone).id;
  await buyOnline(p.productId, 1);
  const before = await row(p.id);
  await assert.rejects(undo(p.id, correctionId), code("online_stock_already_used"));
  assert.deepEqual(await row(p.id), before);
  assert.equal((await product(p.productId)).readyQty, 1);
});

test("online: anulare simultană cu o comandă online => stocul nu devine negativ și nu se dublează", { skip }, async () => {
  for (let i = 0; i < 8; i++) {
    const p = await productLine({ declared: 1, online: 0 });
    const c = await restock(p.id, 1);
    const [sold, undone] = await Promise.allSettled([buyOnline(p.productId, 1), undo(p.id, c.corrections[0].id)]);
    assert.equal([sold, undone].filter((x) => x.status === "fulfilled").length, 1);
    assert.equal((await product(p.productId)).readyQty, 0);
    assert.equal((await row(p.id)).availableQty, undone.status === "fulfilled" ? 1 : 0);
  }
});

test("online: unicat readăugat și anulat; unicat cu stoc neurmărit comandat între timp => refuz", { skip }, async () => {
  const p = await productLine({ declared: 1, unique: true });
  const c = await restock(p.id, 1);
  assert.deepEqual(await product(p.productId), { readyQty: 1, availability: "READY" });
  await undo(p.id, c.corrections[0].id);
  assert.deepEqual(await product(p.productId), { readyQty: 0, availability: "SOLD_OUT" });
  assert.equal((await row(p.id)).onlineReleasedAt, null);
  // după o nouă readăugare, o comandă face anularea imposibilă
  const again = await restock(p.id, 1);
  await buyOnline(p.productId, 1);
  await assert.rejects(undo(p.id, again.corrections.find((x) => !x.undone).id), code("online_stock_already_used"));

  const u = await productLine({ declared: 1, unique: true, untracked: true });
  const cu = await restock(u.id, 1);
  const ship = (status) =>
    prisma.order.create({
      data: {
        orderNumber: key("ord"), paymentMethod: "COD", status, subtotal: 10, shippingTotal: 0, total: 10, shippingAddress: {},
        shipments: { create: { vendorId: ids.vendor, items: { create: { productId: u.productId, title: "Glob", qty: 1, price: 10 } } } },
      },
    });
  await ship("PENDING");
  await assert.rejects(undo(u.id, cu.corrections[0].id), code("online_stock_already_used"));
  await prisma.order.updateMany({ where: { shipments: { some: { items: { some: { productId: u.productId } } } } }, data: { status: "CANCELLED" } });
  await undo(u.id, cu.corrections[0].id);
  assert.deepEqual(await product(u.productId), { readyQty: null, availability: "SOLD_OUT" });
});

test("rezervări /cadou: fără confirmarea exactă nu se salvează; confirmat => rezervarea rămâne neatinsă", { skip }, async () => {
  const id = await ids.line(3);
  const res = await reserve(id, 2);
  await correct(id, 1, "DAMAGED"); // rămân 2: acoperit, fără confirmare
  await assert.rejects(correct(id, 1, "NOT_SENT"), code("reservations_affected"));
  await assert.rejects(correct(id, 1, "NOT_SENT", { confirmedReservedQty: 1 }), code("reservations_affected"));
  await assert.rejects(
    reception.markDamaged({ id, body: { quantity: 1, reason: "spart" }, idempotencyKey: key("dmg"), adminId: ids.admin }),
    code("reservations_affected")
  );
  assert.equal((await row(id)).availableQty, 2);
  const snapshot = () => prisma.artfestFairReservation.findUnique({ where: { id: res.id }, include: { lines: true, events: true } });
  const before = await snapshot();
  const ok = await correct(id, 1, "NOT_SENT", { confirmedReservedQty: 2 });
  assert.equal(ok.corrections[0].reservationsUncoveredQty, 1);
  assert.deepEqual(await snapshot(), before);
});

test("închiderea târgului: netrimise absente din retur, deteriorate separat, vânzări și decont neschimbate, fără dublare online", { skip }, async () => {
  const p = await productLine({ declared: 10, online: 0 });
  const all = await productLine({ declared: 2, online: 0 });
  await sell(p.id, 3);
  const body = { vendorId: ids.vendor, periodFrom: new Date(Date.now() - 864e5).toISOString().slice(0, 10), periodTo: new Date(Date.now() + 864e5).toISOString().slice(0, 10) };
  const settlement = await settlements.previewSettlement({ body });
  const saleRows = () => prisma.artfestFairSaleLine.findMany({ where: { inventoryItemId: p.id } });
  const sales = await saleRows();

  await restock(p.id, 2);
  await correct(p.id, 1, "DAMAGED", { note: "NOTA-SECRETA" });
  await restock(all.id, 2);

  await prisma.artfestFair.update({ where: { id: ids.fair }, data: { endsAt: new Date(Date.now() - 1000) } });
  const { items } = await returns.listReturnCandidates({ registrationId: ids.reg });
  assert.equal(items.some((i) => i.inventoryItemId === all.id), false);
  const c = items.find((i) => i.inventoryItemId === p.id);
  assert.deepEqual([c.maxFromStock, c.maxDamaged, c.maxRejected], [4, 1, 0]);

  const make = (line) =>
    returns.createReturn({ adminId: ids.admin, body: { registrationId: ids.reg, reason: "FAIR_ENDED_UNSOLD", method: "PICKUP", lines: [{ inventoryItemId: p.id, ...line }] } });
  await assert.rejects(make({ qtyFromStock: 5, qtyRejected: 0, qtyDamaged: 1 })); // netrimisele nu se pot strecura
  const ret = await make({ qtyFromStock: 4, qtyRejected: 0, qtyDamaged: 1 });
  await returns.shipReturn({ id: ret.id, idempotencyKey: key("ship"), adminId: ids.admin });
  await returns.confirmReturn({
    id: ret.id, idempotencyKey: key("conf"), actor: { userId: ids.vUser, vendorId: ids.vendor },
    body: { lines: [{ returnLineId: ret.lines[0].id, receivedQty: 4, receivedDamagedQty: 1 }] },
  });

  const r = await row(p.id);
  assert.deepEqual([r.status, r.receivedQty, r.soldQty, r.returnedQty, r.damagedReturnedQty, r.availableQty], ["CLOSED", 8, 3, 4, 1, 0]);
  // 10 scăzute la trimitere = 3 vândute + 1 deteriorată + 6 revenite (2 netrimise + 4 returnate)
  assert.equal((await product(p.productId)).readyQty, 6);
  assert.deepEqual(await saleRows(), sales);
  assert.deepEqual(await settlements.previewSettlement({ body }), settlement);

  const vendorInventory = await inventory.listInventory({ vendorId: ids.vendor });
  // și după închiderea liniei: motiv, cantitate, dată - nimic altceva
  const closed = vendorInventory.items.find((i) => i.id === p.id).reception.corrections;
  assert.deepEqual(closed.map((x) => [x.reason, x.quantity]).sort(), [["DAMAGED", 1], ["NOT_SENT", 2]]);
  for (const entry of closed) assert.deepEqual(Object.keys(entry).sort(), ["at", "quantity", "reason", "reasonLabel"]);
  const vendorView = JSON.stringify(vendorInventory);
  assert.ok(vendorView.includes("Produs netrimis"));
  for (const secret of ["NOTA-SECRETA", ids.admin, "admin-c-"]) assert.equal(vendorView.includes(secret), false, secret);
  await prisma.artfestFair.update({ where: { id: ids.fair }, data: { endsAt: new Date(Date.now() + 10 * 864e5) } });
});

test("corecție + anulare: respectă CHECK-urile, istoricul și filtrul din listă", { skip }, async () => {
  const id = await ids.line(5);
  await correct(id, 2, "NOT_SENT", { note: "lipsă" });
  const damaged = await correct(id, 3, "DAMAGED");
  let r = await row(id);
  assert.deepEqual([r.receivedQty, r.damagedQty, r.availableQty], [3, 3, 0]);
  const list = await reception.listAdminInventory({ filter: "corrected" });
  assert.equal(list.items.find((i) => i.id === id).notSentQty, 2);

  const undoKey = key("undo");
  const undo = (idempotencyKey) => svc.undoReceptionCorrection({ id, correctionId: damaged.corrections[0].id, body: { note: "greșeală" }, idempotencyKey, adminId: ids.admin });
  // două anulări simultane, operațiuni diferite => una singură
  const results = await Promise.allSettled([undo(undoKey), undo(key("undo"))]);
  assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(results.find((x) => x.status === "rejected").reason.code, "correction_already_undone");
  r = await row(id);
  assert.deepEqual([r.receivedQty, r.damagedQty, r.availableQty], [3, 0, 3]);
});

test("corecție simultană cu POS: niciodată stoc negativ, reușește una singură pe ultima bucată", { skip }, async () => {
  for (let i = 0; i < 8; i++) {
    const id = await ids.line(1);
    const results = await Promise.allSettled([sell(id, 1), correct(id, 1, i % 2 ? "DAMAGED" : "NOT_SENT")]);
    assert.equal(results.filter((x) => x.status === "fulfilled").length, 1, JSON.stringify(results.map((x) => x.reason?.code)));
    const r = await row(id);
    assert.equal(r.availableQty, 0);
    assert.equal(r.soldQty, results[0].status === "fulfilled" ? 1 : 0);
  }
});

test("doi administratori, aceeași lipsă: o singură corecție; aceeași cheie: o singură mișcare", { skip }, async () => {
  const id = await ids.line(10);
  const seen = { expectedReceivedQty: 10, expectedDamagedQty: 0 };
  const results = await Promise.allSettled([correct(id, 2, "NOT_SENT", seen), correct(id, 2, "NOT_SENT", seen)]);
  assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(results.find((x) => x.status === "rejected").reason.code, "correction_stale");

  const same = key("same");
  const again = () => svc.correctReception({ id, body: { quantity: 1, reason: "DAMAGED" }, idempotencyKey: same, adminId: ids.admin });
  const replays = await Promise.all([again(), again(), again()]);
  assert.equal(replays.filter((x) => x.replayed).length, 2);
  const r = await row(id);
  assert.deepEqual([r.receivedQty, r.damagedQty, r.availableQty], [8, 1, 7]);
});
