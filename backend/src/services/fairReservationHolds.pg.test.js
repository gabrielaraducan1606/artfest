// Test de integrare OPT-IN pe un PostgreSQL LOCAL de test (NICIODATĂ DEV / producție): stocul rezervat
// online (solicitări 12 h, rezervări confirmate până la termenul de ridicare) față de POS, cu motorul POS
// real. Acoperă concurența (rezervare vs rezervare, rezervare vs POS, POS vs POS, anulare vs finalizare,
// expirare vs finalizare / confirmare), eliberarea explicită din POS și finalizarea fără dublă scădere.
// Fără rețea, fără email, fără notificări reale.
//
// Rulare:
//   CADOU_PG_URL=postgresql://postgres@127.0.0.1:<port>/<db> node --test --test-concurrency=1 src/services/fairReservationHolds.pg.test.js
// Testul ȘTERGE datele târgului din baza indicată; refuză orice URL care nu e local.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";

const PG_URL = process.env.CADOU_PG_URL || "";
const isLocal = /^postgres(ql)?:\/\/[^@]*@(127\.0\.0\.1|localhost):\d+\//.test(PG_URL);
const skip = !PG_URL ? "CADOU_PG_URL nesetat (test opt-in)" : !isLocal ? "CADOU_PG_URL trebuie să fie o bază LOCALĂ de test" : false;

let prisma, cat, res, pos, adminSvc;
const realFetch = globalThis.fetch;
const ids = {};
const HOUR = 3600 * 1000;
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Bucharest" }).format(new Date());
const noop = async () => {};
let phoneSeq = 300000;
const nextPhone = () => `07${String(phoneSeq++).padStart(8, "0")}`;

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
  delete process.env.FAIR_RESERVATION_NOTIFY_EMAIL;
  delete process.env.FAIR_CATALOG_PROMOS_ACTIVATION;
  process.env.RESEND_API_KEY = "";
  globalThis.fetch = async (url) => {
    throw new Error(`rețea blocată în test: ${String(url)}`);
  };
  ({ prisma } = await import("../db.js"));
  cat = await import("./fairCatalogService.js");
  res = await import("./fairReservationService.js");
  pos = await import("./artfestFairPosService.js");
  adminSvc = await import("./fairCatalogAdminService.js");
  await seed();
});

after(async () => {
  globalThis.fetch = realFetch;
  if (prisma) await prisma.$disconnect();
});

async function seed() {
  const { ARTFEST_FAIR_KEY } = await import("../config/artfestFair.js");
  await prisma.$executeRawUnsafe(`TRUNCATE "ArtfestFairReservationEvent","ArtfestFairReservationLine","ArtfestFairReservation","ArtfestFairCatalogPromo","ArtfestFairCatalogPackaging","ArtfestFairCatalogItem","ArtfestFairCatalogItemCategory","ArtfestFairCatalogCategory","ArtfestFairCatalogSettings" CASCADE`);
  await prisma.$executeRawUnsafe(`TRUNCATE "ArtfestFair" CASCADE`);
  const stamp = Date.now();
  ids.admin = (await prisma.user.create({ data: { email: `admin-h-${stamp}@test.invalid`, role: "ADMIN" } })).id;
  const vUser = await prisma.user.create({ data: { email: `vendor-h-${stamp}@test.invalid`, role: "VENDOR" } });
  const vendor = await prisma.vendor.create({ data: { displayName: "Atelier Rezervări", delivery: [], userId: vUser.id } });
  const fair = await prisma.artfestFair.create({
    data: { key: ARTFEST_FAIR_KEY, title: "Târgul de Crăciun", city: "Buzău", endsAt: new Date(Date.now() + 10 * 24 * HOUR), salesOpen: true, commissionBps: 1000 },
  });
  ids.fair = fair.id;
  const reg = await prisma.artfestFairRegistration.create({
    data: { fairId: fair.id, vendorId: vendor.id, submittedByUserId: vUser.id, participationType: "PARTICIPARE_FIZICA", contactName: "X", contactPhone: "0700000000", contactEmail: "x@test.invalid", termsAcceptedAt: new Date(), status: "APPROVED" },
  });
  let bc = 1;
  const v = { registrationId: reg.id, vendorId: vendor.id, storeNameSnapshot: "Atelier Rezervări" };
  const item = (key, title, qty, extra = {}) =>
    prisma.artfestFairInventoryItem
      .create({ data: { fairId: fair.id, variantKey: `manual:${key}`, titleSnapshot: title, priceSnapshotCents: 10000, barcode: afCode(700000 + bc++), declaredQty: 20, status: "RECEIVED", receivedAt: new Date(), receivedQty: qty, availableQty: qty, ...v, ...extra } })
      .then((x) => x.id);
  ids.RACE = await item("race", "Ultima bucată (rezervare vs POS)", 1);
  ids.TWO = await item("two", "Ultima bucată (POS vs POS)", 1);
  ids.PART = await item("part", "Parțial rezervat", 3);
  ids.MIX = await item("mix", "Două rezervări", 3);
  ids.CVC = await item("cvc", "Anulare vs finalizare", 1);
  ids.EVC = await item("evc", "Expirare vs finalizare", 1);
  ids.EVF = await item("evf", "Expirare vs confirmare", 1);
  ids.REL1 = await item("rel1", "Lumânare", 2);
  ids.REL2 = await item("rel2", "Coroniță", 2);
  ids.HID = await item("hid", "Ascuns după expirare", 1);
  ids.DL = await item("dl", "Termen prelungit", 1);
  ids.H12 = await item("h12", "Solicitare 12 h", 1);
  ids.BAG = await item("bag", "Pungă mică", 50, { registrationId: null, vendorId: null, storeNameSnapshot: null, priceSnapshotCents: 500, finalPriceCents: 500 });

  await adminSvc.ensureCatalogSetup({ db: prisma, adminId: ids.admin });
  const bag = await prisma.artfestFairCatalogPackaging.findFirst({ where: { fairId: fair.id, kind: "BAG" }, orderBy: { sortOrder: "asc" } });
  await adminSvc.updatePackaging({ id: bag.id, body: { inventoryItemId: ids.BAG, isActive: true }, adminId: ids.admin, db: prisma });
  ids.bagOption = bag.id;
  await adminSvc.updateCatalogSettings({ body: { catalogEnabled: true, reservationsEnabled: true }, adminId: ids.admin, db: prisma });
  cat.invalidateCatalogCache();
}

async function submit(items, { packaging = [], phone = nextPhone() } = {}) {
  const cart = { items, packaging };
  const quote = await cat.quoteCart({ db: prisma, cart });
  const out = await res.submitReservation({
    db: prisma,
    idempotencyKey: `key-${Math.random().toString(36).slice(2)}-${Date.now()}`,
    env: {},
    sendEmail: noop,
    notify: noop,
    body: { ...cart, name: "Client Test", phone, pickupDate: today(), paymentMethod: "CASH_ON_PICKUP", formStartedAt: Date.now() - 10_000, quoteHash: quote.quoteHash },
  });
  out.id = (await prisma.artfestFairReservation.findUnique({ where: { reference: out.reservation.reference } })).id;
  return out;
}
const confirm = (id, extra = {}) => res.confirmReservation({ id, body: { setAsideConfirmed: true, ...extra }, adminId: ids.admin, db: prisma });
const sell = (inventoryItemId, quantity = 1, now = new Date()) =>
  pos.createSale({ body: { lines: [{ inventoryItemId, quantity }], paymentMethod: "CASH" }, idempotencyKey: `pos-h-${Math.random().toString(36).slice(2)}`, adminId: ids.admin, db: prisma, now });
const stock = async (id) => (await prisma.artfestFairInventoryItem.findUnique({ where: { id } })).availableQty;
const barcodeOf = async (id) => (await prisma.artfestFairInventoryItem.findUnique({ where: { id } })).barcode;
const entry = async (itemId, now = new Date()) => {
  const data = await cat.loadCatalogData({ db: prisma, now, scope: "public", itemIds: [itemId] });
  return data.entries.find((e) => e.item.id === itemId) || null;
};
const rejects = async (p, code) => {
  try {
    await p;
  } catch (e) {
    assert.equal(e.code, code, `${e.code}: ${e.message}`);
    return e;
  }
  assert.fail(`aștepta eroarea ${code}`);
};

test("rezervare online vs vânzare POS SIMULTANE pentru ultima bucată => exact una reușește, stoc coerent", { skip }, async () => {
  const sales = await prisma.artfestFairSale.count();
  const [r, s] = await Promise.allSettled([submit([{ id: ids.RACE, quantity: 1 }]), sell(ids.RACE)]);
  assert.equal([r, s].filter((x) => x.status === "fulfilled").length, 1, JSON.stringify([r.reason?.code, s.reason?.code]));
  if (r.status === "fulfilled") {
    assert.equal(s.reason.code, "cart_not_sellable");
    assert.ok(s.reason.problems[0].reasons.includes("reserved_online"));
    assert.equal(await stock(ids.RACE), 1);
    assert.equal(await prisma.artfestFairSale.count(), sales);
  } else {
    assert.equal(r.reason.code, "cart_changed");
    assert.equal(await stock(ids.RACE), 0);
    assert.equal(await prisma.artfestFairSale.count(), sales + 1);
  }
});

test("două vânzări POS SIMULTANE pentru ultima bucată => una singură, stocul nu scade sub 0", { skip }, async () => {
  const out = await Promise.allSettled([sell(ids.TWO), sell(ids.TWO)]);
  assert.equal(out.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(await stock(ids.TWO), 0);
});

test("parțial rezervat: scanarea arată rezervarea; se vinde doar ce e liber; apoi produsul apare „rezervat”", { skip }, async () => {
  const a = await submit([{ id: ids.PART, quantity: 2 }]);
  await confirm(a.id);
  const scan = await pos.scanBarcode({ barcode: await barcodeOf(ids.PART), db: prisma });
  assert.equal(scan.physicalQty, 3);
  assert.equal(scan.reservedQty, 2);
  assert.equal(scan.freeQty, 1);
  assert.equal(scan.reservations[0].reference, a.reservation.reference);
  assert.ok(!scan.reasons.includes("reserved_online"), "o bucată liberă se poate vinde");
  const e = await rejects(sell(ids.PART, 2), "cart_not_sellable");
  assert.ok(e.problems[0].reasons.includes("reserved_online"));
  await sell(ids.PART, 1);
  assert.equal(await stock(ids.PART), 2);
  const after = await pos.scanBarcode({ barcode: await barcodeOf(ids.PART), db: prisma });
  assert.ok(after.reasons.includes("reserved_online"));
  const pub = await entry(ids.PART);
  assert.equal(pub.reservedOut, true);
  assert.equal(pub.publicAvailable, 0);
  // finalizarea rezervării corecte NU e blocată de propria rezervare; stocul scade o singură dată
  const done = await res.checkoutReservation({ id: a.id, body: { paymentMethod: "CASH" }, adminId: ids.admin, db: prisma });
  assert.equal(done.reservation.status, "COMPLETED");
  assert.equal(await stock(ids.PART), 0);
  assert.equal(await entry(ids.PART), null, "vândut integral => dispare");
});

test("finalizare cu altă rezervare pe același produs: doar bucățile proprii, fără dublă scădere", { skip }, async () => {
  const a = await submit([{ id: ids.MIX, quantity: 1 }]);
  const b = await submit([{ id: ids.MIX, quantity: 2 }]);
  await confirm(a.id);
  await rejects(submit([{ id: ids.MIX, quantity: 1 }]), "cart_changed");
  const prev = await res.previewCheckout({ id: a.id, db: prisma });
  assert.equal(prev.canConfirm, true);
  const sales = await prisma.artfestFairSale.count();
  await res.checkoutReservation({ id: a.id, body: { paymentMethod: "CARD" }, adminId: ids.admin, db: prisma });
  assert.equal(await stock(ids.MIX), 2);
  assert.equal(await prisma.artfestFairSale.count(), sales + 1);
  // B (solicitare) ține în continuare restul: POS-ul nu le vinde
  await rejects(sell(ids.MIX, 1), "cart_not_sellable");
  await confirm(b.id);
  await res.checkoutReservation({ id: b.id, body: { paymentMethod: "CASH" }, adminId: ids.admin, db: prisma });
  assert.equal(await stock(ids.MIX), 0);
  assert.equal(await prisma.artfestFairSale.count(), sales + 2);
});

test("anulare vs finalizare SIMULTANE => exact una câștigă; fără vânzare la o rezervare anulată", { skip }, async () => {
  const a = await submit([{ id: ids.CVC, quantity: 1 }]);
  await confirm(a.id);
  const sales = await prisma.artfestFairSale.count();
  const [c, k] = await Promise.allSettled([
    res.cancelReservation({ id: a.id, body: { reason: "Clientul a renunțat" }, adminId: ids.admin, db: prisma, notify: noop }),
    res.checkoutReservation({ id: a.id, body: { paymentMethod: "CASH" }, adminId: ids.admin, db: prisma }),
  ]);
  assert.equal([c, k].filter((x) => x.status === "fulfilled").length, 1, JSON.stringify([c.reason?.code, k.reason?.code]));
  const r = await prisma.artfestFairReservation.findUnique({ where: { id: a.id } });
  if (k.status === "fulfilled") {
    assert.equal(r.status, "COMPLETED");
    assert.ok(r.saleId);
    assert.equal(await stock(ids.CVC), 0);
    assert.equal(await prisma.artfestFairSale.count(), sales + 1);
  } else {
    assert.equal(r.status, "CANCELED");
    assert.equal(r.saleId, null);
    assert.equal(await stock(ids.CVC), 1);
    assert.equal(await prisma.artfestFairSale.count(), sales);
  }
});

test("expirare vs finalizare SIMULTANE (după termen) => niciodată „vândut + expirat”", { skip }, async () => {
  const a = await submit([{ id: ids.EVC, quantity: 1 }]);
  const deadline = new Date(Date.now() + 2 * HOUR);
  await confirm(a.id, { pickupDeadlineAt: deadline.toISOString() });
  const later = new Date(deadline.getTime() + 60 * 1000);
  const sales = await prisma.artfestFairSale.count();
  await Promise.allSettled([
    res.listReservations({ db: prisma, now: later, notify: noop }),
    res.checkoutReservation({ id: a.id, body: { paymentMethod: "CASH" }, adminId: ids.admin, db: prisma, now: later }),
  ]);
  const r = await prisma.artfestFairReservation.findUnique({ where: { id: a.id } });
  const events = (await prisma.artfestFairReservationEvent.findMany({ where: { reservationId: a.id } })).map((e) => e.type);
  if (r.status === "COMPLETED") {
    assert.ok(r.saleId);
    assert.ok(!events.includes("EXPIRED"), "o rezervare vândută nu e marcată și expirată");
    assert.equal(await prisma.artfestFairSale.count(), sales + 1);
    assert.equal(await stock(ids.EVC), 0);
  } else {
    assert.equal(r.status, "EXPIRED");
    assert.equal(r.saleId, null);
    assert.equal(await prisma.artfestFairSale.count(), sales);
    assert.equal(await stock(ids.EVC), 1);
  }
});

test("expirare vs confirmare SIMULTANE => o singură stare finală, cu evenimentul corespunzător", { skip }, async () => {
  const a = await submit([{ id: ids.EVF, quantity: 1 }]);
  // ziua de ridicare a trecut: întreținerea o expiră; confirmarea concurentă
  const tomorrow = new Date(Date.now() + 26 * HOUR);
  await Promise.allSettled([
    res.listReservations({ db: prisma, now: tomorrow, notify: noop }),
    res.confirmReservation({ id: a.id, body: { setAsideConfirmed: true }, adminId: ids.admin, db: prisma, now: new Date() }),
  ]);
  const r = await prisma.artfestFairReservation.findUnique({ where: { id: a.id } });
  const events = (await prisma.artfestFairReservationEvent.findMany({ where: { reservationId: a.id } })).map((e) => e.type);
  assert.ok(["EXPIRED", "CONFIRMED"].includes(r.status), r.status);
  assert.ok(events.includes(r.status));
  assert.equal(events.filter((t) => t === "EXPIRED" || t === "CONFIRMED").length, 1, events.join(","));
  assert.equal(await stock(ids.EVF), 1, "inventarul real neatins");
});

test("eliberare la casă (parțială): produsul iese din rezervare, totalurile se recalculează, clientul trebuie anunțat", { skip }, async () => {
  const a = await submit([{ id: ids.REL1, quantity: 1 }, { id: ids.REL2, quantity: 2 }], { packaging: [{ id: ids.bagOption, quantity: 1 }] });
  await confirm(a.id);
  const before = await prisma.artfestFairReservation.findUnique({ where: { id: a.id } });
  assert.equal(before.totalCents, 11000 + 22000 + 500);
  await rejects(sell(ids.REL2, 1), "cart_not_sellable");
  const rel = await res.releaseReservationItem({ id: a.id, body: { inventoryItemId: ids.REL2, reason: "Vândut altui client la casă" }, adminId: ids.admin, db: prisma, notify: noop });
  assert.equal(rel.canceled, false);
  assert.equal(rel.reservation.status, "CONFIRMED");
  assert.equal(rel.reservation.revision, before.revision + 1);
  assert.equal(rel.reservation.changeNoticePending, true);
  const after = await prisma.artfestFairReservation.findUnique({ where: { id: a.id }, include: { lines: true } });
  assert.equal(after.totalCents, 11000 + 500);
  assert.ok(!after.lines.some((l) => l.inventoryItemId === ids.REL2));
  const ev = await prisma.artfestFairReservationEvent.findFirst({ where: { reservationId: a.id, type: "RELEASED_AT_POS" } });
  assert.equal(ev.data.reason, "Vândut altui client la casă");
  assert.equal(ev.actorUserId, ids.admin);
  // vânzarea către alt client merge acum; inventarul real nu a fost atins de eliberare
  assert.equal(await stock(ids.REL2), 2);
  await sell(ids.REL2, 2);
  // rezervarea rămasă nu se poate finaliza până nu e anunțat clientul
  await rejects(res.checkoutReservation({ id: a.id, body: { paymentMethod: "CASH" }, adminId: ids.admin, db: prisma }), "change_notice_pending");
  await res.markCustomerNotified({ id: a.id, adminId: ids.admin, db: prisma });
  const done = await res.checkoutReservation({ id: a.id, body: { paymentMethod: "CASH" }, adminId: ids.admin, db: prisma });
  const sale = await prisma.artfestFairSale.findUnique({ where: { id: done.saleId } });
  assert.equal(sale.totalPaidCents, 11500);
  assert.equal(await stock(ids.REL1), 1);
  // eliberarea pe o rezervare închisă e refuzată
  await rejects(res.releaseReservationItem({ id: a.id, body: { inventoryItemId: ids.REL1, reason: "test test" }, adminId: ids.admin, db: prisma, notify: noop }), "invalid_status");
});

test("produs ascuns: expirarea rezervării nu îl readuce în catalog", { skip }, async () => {
  const a = await submit([{ id: ids.HID, quantity: 1 }]);
  const deadline = new Date(Date.now() + 2 * HOUR);
  await confirm(a.id, { pickupDeadlineAt: deadline.toISOString() });
  await adminSvc.setItemFlags({ id: ids.HID, body: { hidden: true }, adminId: ids.admin, db: prisma });
  const later = new Date(deadline.getTime() + 60 * 1000);
  await res.listReservations({ db: prisma, now: later, notify: noop });
  const hid = await entry(ids.HID, later);
  assert.equal(hid.visible, false);
  assert.equal(hid.catalogReason, "hidden");
  cat.invalidateCatalogCache();
  const snap = await cat.getPublicCatalog({ db: prisma, now: later });
  assert.ok(!snap.catalog.items.some((i) => i.id === ids.HID));
});

test("termen: prelungire din Admin; reactivarea unei rezervări expirate doar dacă stocul e încă liber", { skip }, async () => {
  const a = await submit([{ id: ids.DL, quantity: 1 }]);
  const deadline = new Date(Date.now() + 2 * HOUR);
  await confirm(a.id, { pickupDeadlineAt: deadline.toISOString() });
  const ext = new Date(Date.now() + 30 * HOUR);
  const r1 = await res.setDeadline({ id: a.id, body: { pickupDeadlineAt: ext.toISOString() }, adminId: ids.admin, db: prisma });
  assert.equal(new Date(r1.reservation.pickupDeadlineAt).getTime(), ext.getTime());
  // după termen -> EXPIRED -> reactivare cu termen nou
  const later = new Date(ext.getTime() + 60 * 1000);
  await res.listReservations({ db: prisma, now: later, notify: noop });
  assert.equal((await prisma.artfestFairReservation.findUnique({ where: { id: a.id } })).status, "EXPIRED");
  const ext2 = new Date(later.getTime() + 5 * HOUR);
  const r2 = await res.setDeadline({ id: a.id, body: { pickupDeadlineAt: ext2.toISOString() }, adminId: ids.admin, db: prisma, now: later });
  assert.equal(r2.reservation.status, "CONFIRMED");
  assert.equal(r2.reservation.holdsStock, true);
  // altă vânzare ia bucata după o nouă expirare => reactivarea e refuzată (conflict), nu se suprascrie
  const later2 = new Date(ext2.getTime() + 60 * 1000);
  await res.listReservations({ db: prisma, now: later2, notify: noop });
  await sell(ids.DL, 1, later2);
  await rejects(res.setDeadline({ id: a.id, body: { pickupDeadlineAt: new Date(later2.getTime() + 5 * HOUR).toISOString() }, adminId: ids.admin, db: prisma, now: later2 }), "availability_conflict");
  assert.equal((await prisma.artfestFairReservation.findUnique({ where: { id: a.id } })).status, "EXPIRED");
});

test("solicitare neconfirmată: ține stocul 12 h, apoi îl eliberează (calculat la citire); Admin vede că nu mai ține", { skip }, async () => {
  const a = await submit([{ id: ids.H12, quantity: 1 }]);
  assert.equal((await entry(ids.H12, new Date(Date.now() + 11 * HOUR))).reservedOut, true);
  const late = new Date(Date.now() + 13 * HOUR);
  const e = await entry(ids.H12, late);
  assert.equal(e.publicAvailable, 1);
  assert.equal(e.reservedOut, false);
  const view = await res.getReservation({ id: a.id, db: prisma, now: late });
  assert.equal(view.reservation.status, "PENDING");
  assert.equal(view.reservation.holdsStock, false);
  assert.equal(view.reservation.holdLapsed, true);
  // în 12 h, POS-ul nu o vinde; după, da
  await rejects(sell(ids.H12, 1), "cart_not_sellable");
  await sell(ids.H12, 1, late);
  assert.equal(await stock(ids.H12), 0);
});
