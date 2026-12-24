// Test de integrare OPT-IN pe un PostgreSQL LOCAL de test (NICIODATĂ DEV / producție):
//  - modificarea unei rezervări după încheierea campaniei păstrează prețul / reducerea promise pentru
//    cantitățile deja rezervate; pungile / accesoriile adăugate primesc prețul curent;
//  - o cantitate mărită care ar amesteca prețul promis cu cel curent e semnalată, nu salvată;
//  - prețul accesoriilor: sursa unică = inventarul (catalog = rezervare = POS); un preț configurat diferit
//    e refuzat; la casă clientul plătește prețul confirmat chiar dacă inventarul s-a schimbat între timp;
//  - sumele vânzătorilor nu se recalculează (reducerea Artfest nu le atinge).
//
// Rulare:
//   CADOU_PG_URL=postgresql://postgres@127.0.0.1:<port>/<db> node --test --test-concurrency=1 src/services/fairReservationEditPromise.pg.test.js

import { test, before, after } from "node:test";
import assert from "node:assert/strict";

const PG_URL = process.env.CADOU_PG_URL || "";
const isLocal = /^postgres(ql)?:\/\/[^@]*@(127\.0\.0\.1|localhost):\d+\//.test(PG_URL);
const skip = !PG_URL ? "CADOU_PG_URL nesetat (test opt-in)" : !isLocal ? "CADOU_PG_URL trebuie să fie o bază LOCALĂ de test" : false;

let prisma, cat, res, pos, adminSvc;
const realFetch = globalThis.fetch;
const ids = {};
const opt = {};
const HOUR = 3600 * 1000;
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Bucharest" }).format(new Date());
const noop = async () => {};
let phoneSeq = 700000;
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
  ids.admin = (await prisma.user.create({ data: { email: `admin-e-${stamp}@test.invalid`, role: "ADMIN" } })).id;
  const vUser = await prisma.user.create({ data: { email: `vendor-e-${stamp}@test.invalid`, role: "VENDOR" } });
  const vendor = await prisma.vendor.create({ data: { displayName: "Atelier Promisiuni", delivery: [], userId: vUser.id } });
  const fair = await prisma.artfestFair.create({
    data: { key: ARTFEST_FAIR_KEY, title: "Târgul de Crăciun", city: "Buzău", endsAt: new Date(Date.now() + 10 * 24 * HOUR), salesOpen: true, commissionBps: 1000 },
  });
  ids.fair = fair.id;
  const reg = await prisma.artfestFairRegistration.create({
    data: { fairId: fair.id, vendorId: vendor.id, submittedByUserId: vUser.id, participationType: "PARTICIPARE_FIZICA", contactName: "X", contactPhone: "0700000000", contactEmail: "x@test.invalid", termsAcceptedAt: new Date(), status: "APPROVED" },
  });
  let bc = 1;
  const make = (key, cents, qty, extra = {}) =>
    prisma.artfestFairInventoryItem
      .create({ data: { fairId: fair.id, variantKey: `manual:${key}`, titleSnapshot: key, priceSnapshotCents: cents, finalPriceCents: cents, barcode: afCode(1500000 + bc++), declaredQty: qty, status: "RECEIVED", receivedAt: new Date(), receivedQty: qty, availableQty: qty, ...extra } })
      .then((x) => x.id);
  const v = { registrationId: reg.id, vendorId: vendor.id, storeNameSnapshot: "Atelier Promisiuni" };
  // produsele vânzătorului: 120 lei (declarat 100 + adaos) - reducerea Artfest de 10% nu produce pierdere Artfest
  ids.V1 = await make("Vaza", 10000, 6, { ...v, finalPriceCents: 12000 });
  ids.V2 = await make("Cana", 10000, 6, { ...v, finalPriceCents: 12000 });
  ids.BAG = await make("Pungă medie", 700, 20);
  ids.LETTER = await make("Scrisoare", 400, 20);
  ids.CARD = await make("Felicitare", 400, 20);
  await adminSvc.ensureCatalogSetup({ db: prisma, adminId: ids.admin });
  await prisma.artfestFairCatalogPackaging.updateMany({ where: { fairId: fair.id }, data: { isActive: false } });
  await adminSvc.updateCatalogSettings({ body: { catalogEnabled: true, reservationsEnabled: true }, adminId: ids.admin, db: prisma });
  cat.invalidateCatalogCache();
}

const packagingId = async (name) => (await prisma.artfestFairCatalogPackaging.findFirst({ where: { fairId: ids.fair, name } })).id;
const quote = async (items, packaging = []) => {
  cat.invalidateCatalogCache();
  return cat.quoteCart({ db: prisma, cart: { items, packaging } });
};
async function submit(items, packaging = []) {
  const q = await quote(items, packaging);
  const out = await res.submitReservation({
    db: prisma,
    idempotencyKey: `key-${Math.random().toString(36).slice(2)}-${Date.now()}`,
    env: {},
    sendEmail: noop,
    notify: noop,
    body: { items, packaging, name: "Client Promisiune", phone: nextPhone(), pickupDate: today(), paymentMethod: "CASH_ON_PICKUP", formStartedAt: Date.now() - 10_000, quoteHash: q.quoteHash },
  });
  return (await prisma.artfestFairReservation.findUnique({ where: { reference: out.reservation.reference } })).id;
}
const lineOf = async (rid, itemId) => prisma.artfestFairReservationLine.findFirst({ where: { reservationId: rid, inventoryItemId: itemId } });
const rejects = async (p, code) => {
  try {
    await p;
  } catch (e) {
    assert.equal(e.code, code, `${e.code}: ${e.message}`);
    return e;
  }
  assert.fail(`aștepta eroarea ${code}`);
};

test("accesorii: prețul vine din inventar; un preț configurat diferit e refuzat; fără preț => prețul din inventar", { skip }, async () => {
  const wrong = await rejects(
    adminSvc.createPackaging({ body: { name: "Pungă medie", kind: "BAG", displayPriceCents: 800, inventoryItemId: ids.BAG, isActive: true }, adminId: ids.admin, db: prisma }),
    "invalid_fields"
  );
  assert.match(wrong.payload.fields.displayPriceCents, /Prețul vine din inventar \(7,00 lei\)/);
  await adminSvc.createPackaging({ body: { name: "Pungă medie", kind: "BAG", inventoryItemId: ids.BAG, isActive: true, sortOrder: 1 }, adminId: ids.admin, db: prisma });
  await adminSvc.createPackaging({ body: { name: "Scrisoare", kind: "ACCESSORY", displayPriceCents: 400, inventoryItemId: ids.LETTER, isActive: true, sortOrder: 2 }, adminId: ids.admin, db: prisma });
  await adminSvc.createPackaging({ body: { name: "Felicitare", kind: "ACCESSORY", inventoryItemId: ids.CARD, isActive: true, sortOrder: 3 }, adminId: ids.admin, db: prisma });
  opt.bag = await packagingId("Pungă medie");
  opt.letter = await packagingId("Scrisoare");
  opt.card = await packagingId("Felicitare");
  const rows = await prisma.artfestFairCatalogPackaging.findMany({ where: { id: { in: [opt.bag, opt.letter, opt.card] } } });
  assert.deepEqual(rows.map((r) => r.displayPriceCents).sort(), [400, 400, 700]);
  // catalog public = inventar
  cat.invalidateCatalogCache();
  const pub = (await cat.getPublicCatalog({ db: prisma })).catalog.packaging;
  assert.equal(pub.find((p) => p.id === opt.bag).priceCents, 700);
  assert.equal(pub.find((p) => p.id === opt.letter).priceCents, 400);
  // fără preț / produs nelegat: prețul e obligatoriu (nu apare public)
  await rejects(adminSvc.createPackaging({ body: { name: "Nelegat", kind: "BAG" }, adminId: ids.admin, db: prisma }), "invalid_fields");
});

test("campanie 10% încheiată: adăugarea unei pungi / scrisori NU pierde reducerea produsului rezervat", { skip }, async () => {
  await adminSvc.setPromosApproval({ body: { approved: true, previousPriceRulesReviewed: true, financialRulesReviewed: true, note: "Aprobare de test" }, adminId: ids.admin, db: prisma, env: {} });
  const created = await adminSvc.createPromo({ body: { name: "Catalog 10%", percentBps: 1000, scope: "ITEMS", itemIds: [ids.V1, ids.V2], funding: "ARTFEST" }, adminId: ids.admin, db: prisma, env: {} });
  ids.promo = created.promos.find((p) => p.name === "Catalog 10%").id;
  await adminSvc.setPromoStatus({ id: ids.promo, body: { status: "ACTIVE", previewAcknowledged: true }, adminId: ids.admin, db: prisma, env: {} });
  ids.resA = await submit([{ id: ids.V1, quantity: 2 }]);
  ids.resB = await submit([{ id: ids.V2, quantity: 2 }]);
  assert.equal((await lineOf(ids.resA, ids.V1)).lineTotalCents, 21600);
  await res.confirmReservation({ id: ids.resA, body: { setAsideConfirmed: true }, adminId: ids.admin, db: prisma });
  // campania se încheie
  await adminSvc.setPromoStatus({ id: ids.promo, body: { status: "PAUSED" }, adminId: ids.admin, db: prisma, env: {} });
  assert.equal((await quote([{ id: ids.V1, quantity: 2 }])).lines[0].lineTotalCents, 24000, "prețul curent, fără campanie");

  const body = { items: [{ id: ids.V1, quantity: 2 }], packaging: [{ id: opt.bag, quantity: 1 }, { id: opt.letter, quantity: 2 }] };
  const preview = await res.previewReservationUpdate({ id: ids.resA, body, db: prisma });
  assert.equal(preview.ok, true);
  assert.equal(preview.changed, true);
  const v1 = preview.lines.find((l) => l.id === ids.V1);
  assert.equal(v1.status, "kept");
  assert.equal(v1.keptPromise, true);
  assert.equal(v1.promoBps, 1000);
  assert.equal(v1.lineTotalCents, 21600);
  assert.equal(v1.currentLineTotalCents, 24000);
  assert.equal(preview.lines.find((l) => l.id === opt.bag).status, "new");
  assert.equal(preview.totals.totalCents, 21600 + 700 + 800);
  assert.equal(preview.before.totalCents, 21600);

  const saved = await res.updateReservation({ id: ids.resA, body, adminId: ids.admin, db: prisma });
  assert.equal(saved.reservation.totals.totalCents, 21600 + 700 + 800);
  assert.equal(saved.reservation.changeNoticePending, true);
  const line = await lineOf(ids.resA, ids.V1);
  assert.equal(line.promoBps, 1000);
  assert.equal(line.promoId, ids.promo);
  assert.equal(line.lineDiscountCents, 2400);
  const ev = await prisma.artfestFairReservationEvent.findFirst({ where: { reservationId: ids.resA, type: "UPDATED" }, orderBy: { createdAt: "desc" } });
  assert.deepEqual(ev.data.keptPromises, ["Vaza"]);
  // o a doua salvare identică nu schimbă nimic
  const again = await res.previewReservationUpdate({ id: ids.resA, body, db: prisma });
  assert.equal(again.changed, false);
});

test("cantitate mărită cu preț diferit => semnalată în previzualizare și refuzată; redusă => reducerea se păstrează", { skip }, async () => {
  const more = { items: [{ id: ids.V2, quantity: 3 }] };
  const preview = await res.previewReservationUpdate({ id: ids.resB, body: more, db: prisma });
  assert.equal(preview.ok, false);
  assert.equal(preview.blocked.length, 1);
  assert.deepEqual(
    { saved: preview.blocked[0].savedUnitCents, current: preview.blocked[0].currentUnitCents, bps: preview.blocked[0].savedPromoBps },
    { saved: 10800, current: 12000, bps: 1000 }
  );
  const before = await prisma.artfestFairReservation.findUnique({ where: { id: ids.resB } });
  const e = await rejects(res.updateReservation({ id: ids.resB, body: more, adminId: ids.admin, db: prisma }), "price_mix_conflict");
  assert.equal(e.payload.preview.blocked.length, 1);
  const after = await prisma.artfestFairReservation.findUnique({ where: { id: ids.resB } });
  assert.equal(after.revision, before.revision, "nimic salvat");
  assert.equal(after.totalCents, before.totalCents);

  await res.updateReservation({ id: ids.resB, body: { items: [{ id: ids.V2, quantity: 1 }] }, adminId: ids.admin, db: prisma });
  const l = await lineOf(ids.resB, ids.V2);
  assert.deepEqual([l.quantity, l.promoBps, l.lineDiscountCents, l.lineTotalCents], [1, 1000, 1200, 10800]);

  // campania din nou activă, cu același procent: creșterea e permisă (același preț pe bucată)
  await adminSvc.setPromoStatus({ id: ids.promo, body: { status: "ACTIVE", previewAcknowledged: true }, adminId: ids.admin, db: prisma, env: {} });
  await res.updateReservation({ id: ids.resB, body: { items: [{ id: ids.V2, quantity: 2 }] }, adminId: ids.admin, db: prisma });
  const l2 = await lineOf(ids.resB, ids.V2);
  assert.deepEqual([l2.quantity, l2.promoBps, l2.lineTotalCents], [2, 1000, 21600]);
  await adminSvc.setPromoStatus({ id: ids.promo, body: { status: "PAUSED" }, adminId: ids.admin, db: prisma, env: {} });
});

test("POS: clientul plătește prețul confirmat (accesoriu scumpit între timp); reducerea promisă se aplică; vânzătorul neafectat", { skip }, async () => {
  // prețul scrisorii crește în inventar DUPĂ rezervare (doar în baza de test)
  await prisma.artfestFairInventoryItem.update({ where: { id: ids.LETTER }, data: { finalPriceCents: 500, priceSnapshotCents: 500 } });
  cat.invalidateCatalogCache();
  assert.equal((await cat.getPublicCatalog({ db: prisma })).catalog.packaging.find((p) => p.id === opt.letter).priceCents, 500, "clienții noi văd prețul nou");
  const list = await adminSvc.listPackaging({ db: prisma });
  assert.ok(list.options.find((o) => o.id === opt.letter).warnings.some((w) => /s-a schimbat după configurare/.test(w)));
  await rejects(adminSvc.updatePackaging({ id: opt.letter, body: { displayPriceCents: 400 }, adminId: ids.admin, db: prisma }), "invalid_fields");
  await adminSvc.updatePackaging({ id: opt.letter, body: { sortOrder: 2 }, adminId: ids.admin, db: prisma });
  assert.equal((await prisma.artfestFairCatalogPackaging.findUnique({ where: { id: opt.letter } })).displayPriceCents, 500, "evidența urmează inventarul");

  await res.markCustomerNotified({ id: ids.resA, adminId: ids.admin, db: prisma });
  const pv = await res.previewCheckout({ id: ids.resA, db: prisma });
  assert.equal(pv.posTotalCents, 21600 + 700 + 800);
  assert.equal(pv.priceDifference, false);
  const done = await res.checkoutReservation({ id: ids.resA, body: { paymentMethod: "CASH" }, adminId: ids.admin, db: prisma });
  const sale = await prisma.artfestFairSale.findUnique({ where: { id: done.saleId }, include: { lines: true } });
  assert.equal(sale.totalPaidCents, 21600 + 700 + 800, "prețul confirmat, nu prețul nou al scrisorii");
  const byItem = new Map(sale.lines.map((l) => [l.inventoryItemId, l]));
  assert.equal(byItem.get(ids.LETTER).vendorNetCents, 0);
  assert.equal(byItem.get(ids.LETTER).vendorId, null);
  // reducerea Artfest: suma vânzătorului = cea fără reducere (nerecalculată)
  const plain = await pos.previewSale({ body: { lines: [{ inventoryItemId: ids.V2, quantity: 2 }] }, db: prisma });
  const v1 = byItem.get(ids.V1);
  assert.equal(v1.lineDiscountCents, 2400);
  assert.equal(v1.lineGrossCents, 21600);
  assert.equal(byItem.get(ids.LETTER).lineGrossCents, 800);
  assert.equal(v1.vendorNetCents, plain.lines[0].vendorNetCents);
});
