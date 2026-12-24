// Test de integrare OPT-IN pe un PostgreSQL LOCAL de test (NICIODATĂ DEV / producție): accesoriile propuse
// înainte de rezervare (pungi, scrisori, felicitări, set de 7) - configurate în Admin, legate de produse
// Artfest din inventar, cu aceleași reguli de stoc rezervat; excluse din campanii; totaluri separate;
// finalizarea POS le încasează o dată, iar venitul lor NU intră în deconturile vânzătorilor.
//
// Rulare:
//   CADOU_PG_URL=postgresql://postgres@127.0.0.1:<port>/<db> node --test --test-concurrency=1 src/services/fairCatalogAccessories.pg.test.js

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
let phoneSeq = 600000;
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
  ids.admin = (await prisma.user.create({ data: { email: `admin-a-${stamp}@test.invalid`, role: "ADMIN" } })).id;
  const vUser = await prisma.user.create({ data: { email: `vendor-a-${stamp}@test.invalid`, role: "VENDOR" } });
  const vendor = await prisma.vendor.create({ data: { displayName: "Atelier Accesorii", delivery: [], userId: vUser.id } });
  ids.vendor = vendor.id;
  const fair = await prisma.artfestFair.create({
    data: { key: ARTFEST_FAIR_KEY, title: "Târgul de Crăciun", city: "Buzău", endsAt: new Date(Date.now() + 10 * 24 * HOUR), salesOpen: true, commissionBps: 1000 },
  });
  ids.fair = fair.id;
  const reg = await prisma.artfestFairRegistration.create({
    data: { fairId: fair.id, vendorId: vendor.id, submittedByUserId: vUser.id, participationType: "PARTICIPARE_FIZICA", contactName: "X", contactPhone: "0700000000", contactEmail: "x@test.invalid", termsAcceptedAt: new Date(), status: "APPROVED" },
  });
  let bc = 1;
  const make = (key, title, cents, qty, extra = {}) =>
    prisma.artfestFairInventoryItem
      .create({ data: { fairId: fair.id, variantKey: `manual:${key}`, titleSnapshot: title, priceSnapshotCents: cents, finalPriceCents: cents, barcode: afCode(1100000 + bc++), declaredQty: qty, status: "RECEIVED", receivedAt: new Date(), receivedQty: qty, availableQty: qty, ...extra } })
      .then((x) => x.id);
  ids.GIFT = await make("gift", "Lumânare", 10000, 3, { registrationId: reg.id, vendorId: vendor.id, storeNameSnapshot: "Atelier Accesorii", finalPriceCents: 12000 });
  // accesoriile: produse Artfest - stoc propriu (create aici DOAR în baza de test; aplicația nu le creează)
  ids.BAG_S = await make("bag-s", "Pungă de cadou mică", 500, 20);
  ids.BAG_M = await make("bag-m", "Pungă de cadou medie", 700, 20);
  ids.BAG_L = await make("bag-l", "Pungă de cadou mare", 1000, 20);
  ids.LETTER = await make("letter", "Scrisoare", 400, 7);
  // fără stoc disponibil: 5 declarate / primite / vândute (CHECK declaredQty >= 1 din schema inventarului)
  ids.CARD = await make("card", "Felicitare", 400, 0, { declaredQty: 5, receivedQty: 5, soldQty: 5 });
  ids.SET7 = await make("set7", "Set de 7 scrisori", 3000, 2);
  await adminSvc.ensureCatalogSetup({ db: prisma, adminId: ids.admin });
  // opțiunile implicite (pungi / împachetare) create de setup rămân inactive; folosim opțiuni noi, explicite
  await prisma.artfestFairCatalogPackaging.updateMany({ where: { fairId: fair.id }, data: { isActive: false } });
  await adminSvc.updateCatalogSettings({ body: { catalogEnabled: true, reservationsEnabled: true }, adminId: ids.admin, db: prisma });
  cat.invalidateCatalogCache();
}

const create = async (body) => {
  await adminSvc.createPackaging({ body: { isActive: true, ...body }, adminId: ids.admin, db: prisma });
  return (await prisma.artfestFairCatalogPackaging.findFirst({ where: { fairId: ids.fair, name: body.name } })).id;
};
const quote = async (items, packaging) => {
  cat.invalidateCatalogCache();
  return cat.quoteCart({ db: prisma, cart: { items, packaging } });
};
async function submit(items, packaging) {
  const q = await quote(items, packaging);
  const out = await res.submitReservation({
    db: prisma,
    idempotencyKey: `key-${Math.random().toString(36).slice(2)}-${Date.now()}`,
    env: {},
    sendEmail: noop,
    notify: noop,
    body: { items, packaging, name: "Client Accesorii", phone: nextPhone(), pickupDate: today(), paymentMethod: "CASH_ON_PICKUP", formStartedAt: Date.now() - 10_000, quoteHash: q.quoteHash },
  });
  out.id = (await prisma.artfestFairReservation.findUnique({ where: { reference: out.reservation.reference } })).id;
  return out;
}
const stock = async (id) => (await prisma.artfestFairInventoryItem.findUnique({ where: { id } })).availableQty;
const rejects = async (p, code) => {
  try {
    await p;
  } catch (e) {
    assert.equal(e.code, code, `${e.code}: ${e.message}`);
    return e;
  }
  assert.fail(`aștepta eroarea ${code}`);
};

test("Admin: accesorii legate DOAR de produse Artfest, fiecare de alt produs; tip ACCESSORY; ordine", { skip }, async () => {
  await rejects(adminSvc.createPackaging({ body: { name: "Greșit", kind: "ACCESSORY", displayPriceCents: 400, inventoryItemId: ids.GIFT }, adminId: ids.admin, db: prisma }), "invalid_fields");
  opt.bagS = await create({ name: "Pungă de cadou mică", kind: "BAG", displayPriceCents: 500, inventoryItemId: ids.BAG_S, sortOrder: 1 });
  opt.bagM = await create({ name: "Pungă de cadou medie", kind: "BAG", displayPriceCents: 700, inventoryItemId: ids.BAG_M, sortOrder: 2 });
  opt.bagL = await create({ name: "Pungă de cadou mare", kind: "BAG", displayPriceCents: 1000, inventoryItemId: ids.BAG_L, sortOrder: 3 });
  opt.letter = await create({ name: "Scrisoare", kind: "ACCESSORY", displayPriceCents: 400, inventoryItemId: ids.LETTER, sortOrder: 4 });
  opt.card = await create({ name: "Felicitare", kind: "ACCESSORY", displayPriceCents: 400, inventoryItemId: ids.CARD, sortOrder: 5 });
  opt.set7 = await create({ name: "Set de 7 scrisori", kind: "ACCESSORY", displayPriceCents: 3000, inventoryItemId: ids.SET7, sortOrder: 6 });
  await rejects(adminSvc.createPackaging({ body: { name: "Dublură", kind: "ACCESSORY", displayPriceCents: 400, inventoryItemId: ids.LETTER }, adminId: ids.admin, db: prisma }), "invalid_fields");
  await rejects(adminSvc.createPackaging({ body: { name: "Tip greșit", kind: "GIFT", displayPriceCents: 400 }, adminId: ids.admin, db: prisma }), "invalid_fields");
  const list = await adminSvc.listPackaging({ db: prisma });
  const letter = list.options.find((o) => o.id === opt.letter);
  assert.equal(letter.kind, "ACCESSORY");
  assert.equal(letter.inventory.priceCents, 400);
  assert.equal(letter.warnings.length, 0);
  assert.ok(list.options.find((o) => o.id === opt.card).warnings.some((w) => /epuizat|vinde/i.test(w)));
});

test("catalog public: accesoriile apar ordonate, nu ca produse; fără stoc / inactive => nu apar", { skip }, async () => {
  cat.invalidateCatalogCache();
  const snap = await cat.getPublicCatalog({ db: prisma });
  const names = snap.catalog.packaging.map((p) => p.name);
  assert.deepEqual(names, ["Pungă de cadou mică", "Pungă de cadou medie", "Pungă de cadou mare", "Scrisoare", "Set de 7 scrisori"]);
  assert.equal(snap.catalog.packaging.find((p) => p.name === "Set de 7 scrisori").priceCents, 3000);
  assert.equal(snap.catalog.packaging.find((p) => p.name === "Scrisoare").kind, "ACCESSORY");
  for (const id of [ids.BAG_S, ids.LETTER, ids.SET7]) assert.ok(!snap.catalog.items.some((i) => i.id === id), "accesoriul nu e produs");
  await adminSvc.updatePackaging({ id: opt.bagL, body: { isActive: false }, adminId: ids.admin, db: prisma });
  cat.invalidateCatalogCache();
  assert.ok(!(await cat.getPublicCatalog({ db: prisma })).catalog.packaging.some((p) => p.id === opt.bagL));
  await adminSvc.updatePackaging({ id: opt.bagL, body: { isActive: true }, adminId: ids.admin, db: prisma });
  // accesoriu fără stoc: recalcularea refuză
  const q = await quote([{ id: ids.GIFT, quantity: 1 }], [{ id: opt.card, quantity: 1 }]);
  assert.equal(q.ok, false);
  assert.equal(q.problems[0].kind, "packaging");
});

test("totaluri: cadouri + accesorii separat; campania generală NU se aplică accesoriilor", { skip }, async () => {
  await adminSvc.setPromosApproval({ body: { approved: true, previousPriceRulesReviewed: true, financialRulesReviewed: true, note: "Aprobare de test" }, adminId: ids.admin, db: prisma, env: {} });
  const created = await adminSvc.createPromo({ body: { name: "Tot 5%", percentBps: 500, scope: "ALL", funding: "ARTFEST" }, adminId: ids.admin, db: prisma, env: {} });
  const promoId = created.promos.find((p) => p.name === "Tot 5%").id;
  await adminSvc.setPromoStatus({ id: promoId, body: { status: "ACTIVE", previewAcknowledged: true }, adminId: ids.admin, db: prisma, env: {} });
  try {
    const q = await quote([{ id: ids.GIFT, quantity: 1 }], [{ id: opt.bagM, quantity: 1 }, { id: opt.letter, quantity: 2 }, { id: opt.set7, quantity: 1 }]);
    assert.equal(q.ok, true);
    assert.equal(q.totals.productsListCents, 12000);
    assert.equal(q.totals.productsDiscountCents, 600);
    assert.equal(q.totals.bagsCents, 700 + 800 + 3000, "pungi + accesorii, fără reducere");
    assert.equal(q.totals.totalCents, 12000 - 600 + 4500);
    for (const l of q.lines.filter((x) => x.kind === "PACKAGING")) assert.equal(l.lineDiscountCents, 0);
  } finally {
    await adminSvc.setPromoStatus({ id: promoId, body: { status: "PAUSED" }, adminId: ids.admin, db: prisma, env: {} });
    await adminSvc.setPromosApproval({ body: { approved: false }, adminId: ids.admin, db: prisma, env: {} });
  }
});

test("stoc rezervat: accesoriile folosesc aceleași reguli; setul are stoc propriu și NU blochează 7 scrisori", { skip }, async () => {
  const a = await submit([{ id: ids.GIFT, quantity: 1 }], [{ id: opt.letter, quantity: 6 }, { id: opt.set7, quantity: 2 }]);
  ids.resA = a.id;
  // 7 scrisori - 6 ținute = 1 liberă; setul (2) e ținut integral
  const more = await quote([{ id: ids.GIFT, quantity: 1 }], [{ id: opt.letter, quantity: 2 }]);
  assert.equal(more.ok, false);
  assert.equal(more.problems[0].available, 1);
  assert.equal((await quote([{ id: ids.GIFT, quantity: 1 }], [{ id: opt.letter, quantity: 1 }])).ok, true);
  const setAgain = await quote([{ id: ids.GIFT, quantity: 1 }], [{ id: opt.set7, quantity: 1 }]);
  assert.equal(setAgain.ok, false);
  cat.invalidateCatalogCache();
  const pub = (await cat.getPublicCatalog({ db: prisma })).catalog.packaging;
  assert.ok(!pub.some((p) => p.id === opt.set7), "set rezervat integral => nu mai e selectabil");
  assert.equal(pub.find((p) => p.id === opt.letter).maxQty, 1);
  // POS: nu vinde scrisorile ținute de rezervare
  await rejects(pos.createSale({ body: { lines: [{ inventoryItemId: ids.LETTER, quantity: 2 }], paymentMethod: "CASH" }, idempotencyKey: `pos-acc-${Date.now()}`, adminId: ids.admin, db: prisma }), "cart_not_sellable");
  // inventarul real neatins de rezervare
  assert.equal(await stock(ids.LETTER), 7);
  assert.equal(await stock(ids.SET7), 2);
});

test("finalizare POS: cadouri + accesorii încasate o dată; venitul accesoriilor e 100% Artfest (nu în decontul vânzătorului)", { skip }, async () => {
  await res.confirmReservation({ id: ids.resA, body: { setAsideConfirmed: true }, adminId: ids.admin, db: prisma });
  const view = await res.getReservation({ id: ids.resA, db: prisma });
  assert.equal(view.reservation.lines.filter((l) => l.kind === "PRODUCT").length, 1);
  assert.equal(view.reservation.lines.filter((l) => l.kind === "PACKAGING").length, 2);
  const done = await res.checkoutReservation({ id: ids.resA, body: { paymentMethod: "CARD" }, adminId: ids.admin, db: prisma });
  const sale = await prisma.artfestFairSale.findUnique({ where: { id: done.saleId }, include: { lines: true } });
  assert.equal(sale.totalPaidCents, 12000 + 6 * 400 + 2 * 3000);
  const byItem = new Map(sale.lines.map((l) => [l.inventoryItemId, l]));
  for (const id of [ids.LETTER, ids.SET7]) {
    const l = byItem.get(id);
    assert.equal(l.vendorId, null);
    assert.equal(l.vendorNetCents, 0, "accesoriu Artfest: nimic către vânzători");
  }
  assert.ok(byItem.get(ids.GIFT).vendorNetCents > 0);
  assert.deepEqual([await stock(ids.GIFT), await stock(ids.LETTER), await stock(ids.SET7)], [2, 1, 0]);
});
