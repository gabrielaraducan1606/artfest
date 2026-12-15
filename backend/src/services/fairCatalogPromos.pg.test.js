// Test de integrare OPT-IN pe un PostgreSQL LOCAL de test (NICIODATĂ DEV / producție): campaniile de
// reducere ale catalogului /cadou - aprobarea din Admin (fără variabilă de mediu), oprirea de urgență,
// perioada, produse selectate, prețul promis păstrat în rezervare chiar după încheierea campaniei, deconturi
// (Artfest vs vânzător) și faptul că vânzările directe din POS NU primesc reducerea. Fără rețea / email.
//
// Rulare:
//   CADOU_PG_URL=postgresql://postgres@127.0.0.1:<port>/<db> node --test --test-concurrency=1 src/services/fairCatalogPromos.pg.test.js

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
let phoneSeq = 500000;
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
  ids.admin = (await prisma.user.create({ data: { email: `admin-p-${stamp}@test.invalid`, role: "ADMIN" } })).id;
  const vUser = await prisma.user.create({ data: { email: `vendor-p-${stamp}@test.invalid`, role: "VENDOR" } });
  const vendor = await prisma.vendor.create({ data: { displayName: "Atelier Campanii", delivery: [], userId: vUser.id } });
  ids.vendor = vendor.id;
  const fair = await prisma.artfestFair.create({
    data: { key: ARTFEST_FAIR_KEY, title: "Târgul de Crăciun", city: "Buzău", endsAt: new Date(Date.now() + 10 * 24 * HOUR), salesOpen: true, commissionBps: 1000 },
  });
  ids.fair = fair.id;
  const reg = await prisma.artfestFairRegistration.create({
    data: { fairId: fair.id, vendorId: vendor.id, submittedByUserId: vUser.id, participationType: "PARTICIPARE_FIZICA", contactName: "X", contactPhone: "0700000000", contactEmail: "x@test.invalid", termsAcceptedAt: new Date(), status: "APPROVED" },
  });
  let bc = 1;
  const v = { registrationId: reg.id, vendorId: vendor.id, storeNameSnapshot: "Atelier Campanii" };
  const item = (key, extra) =>
    prisma.artfestFairInventoryItem
      .create({ data: { fairId: fair.id, variantKey: `manual:${key}`, titleSnapshot: key, priceSnapshotCents: 10000, barcode: afCode(900000 + bc++), declaredQty: 20, status: "RECEIVED", receivedAt: new Date(), receivedQty: 5, availableQty: 5, ...extra } })
      .then((x) => x.id);
  // produs al vânzătorului: preț de vânzare 120 lei (declarat 100 + adaos) - reducerea Artfest de 5% nu produce pierdere
  ids.V1 = await item("Vaza", { ...v, finalPriceCents: 12000 });
  ids.V2 = await item("Cana", { ...v, finalPriceCents: 12000 });
  ids.OWN = await item("Felicitare Artfest", { priceSnapshotCents: 2000, finalPriceCents: 2000 });
  await adminSvc.ensureCatalogSetup({ db: prisma, adminId: ids.admin });
  await adminSvc.updateCatalogSettings({ body: { catalogEnabled: true, reservationsEnabled: true }, adminId: ids.admin, db: prisma });
  cat.invalidateCatalogCache();
}

const approve = (env = {}) =>
  adminSvc.setPromosApproval({ body: { approved: true, previousPriceRulesReviewed: true, financialRulesReviewed: true, note: "Aprobare de test" }, adminId: ids.admin, db: prisma, env });
const revoke = () => adminSvc.setPromosApproval({ body: { approved: false }, adminId: ids.admin, db: prisma, env: {} });
const createPromo = async (body) => {
  const out = await adminSvc.createPromo({ body, adminId: ids.admin, db: prisma, env: {} });
  return out.promos.find((p) => p.name === body.name).id;
};
const activate = (id, extra = {}) => adminSvc.setPromoStatus({ id, body: { status: "ACTIVE", previewAcknowledged: true, ...extra }, adminId: ids.admin, db: prisma, env: {} });
const pause = (id) => adminSvc.setPromoStatus({ id, body: { status: "PAUSED" }, adminId: ids.admin, db: prisma, env: {} });
const priceOf = async (id) => {
  cat.invalidateCatalogCache();
  const q = await cat.quoteCart({ db: prisma, cart: { items: [{ id, quantity: 1 }], packaging: [] } });
  return q.lines[0];
};
async function submit(items) {
  const cart = { items, packaging: [] };
  cat.invalidateCatalogCache();
  const quote = await cat.quoteCart({ db: prisma, cart });
  const out = await res.submitReservation({
    db: prisma,
    idempotencyKey: `key-${Math.random().toString(36).slice(2)}-${Date.now()}`,
    env: {},
    sendEmail: noop,
    notify: noop,
    body: { ...cart, name: "Client Campanie", phone: nextPhone(), pickupDate: today(), paymentMethod: "CASH_ON_PICKUP", formStartedAt: Date.now() - 10_000, quoteHash: quote.quoteHash },
  });
  out.id = (await prisma.artfestFairReservation.findUnique({ where: { reference: out.reservation.reference } })).id;
  return out;
}
const rejects = async (p, code) => {
  try {
    await p;
  } catch (e) {
    assert.equal(e.code, code, `${e.code}: ${e.message}`);
    return e;
  }
  assert.fail(`aștepta eroarea ${code}`);
};

test("aprobarea din Admin: cere confirmările; fără aprobare nimic nu se activează; variabila de mediu NU aprobă", { skip }, async () => {
  const id = await createPromo({ name: "Artfest 5%", percentBps: 500, scope: "ALL", funding: "ARTFEST" });
  await rejects(activate(id), "activation_not_approved");
  await rejects(adminSvc.setPromoStatus({ id, body: { status: "ACTIVE", previewAcknowledged: true }, adminId: ids.admin, db: prisma, env: { FAIR_CATALOG_PROMOS_ACTIVATION: "approved" } }), "activation_not_approved");
  const bad = await rejects(adminSvc.setPromosApproval({ body: { approved: true }, adminId: ids.admin, db: prisma, env: {} }), "invalid_fields");
  assert.ok(bad.payload.fields.previousPriceRulesReviewed && bad.payload.fields.financialRulesReviewed && bad.payload.fields.note);
  const ok = await approve();
  assert.equal(ok.approval.approved, true);
  assert.equal(ok.approval.approvedById, ids.admin);
  // aprobarea singură nu activează nicio campanie
  assert.ok(ok.promos.every((p) => p.status === "DRAFT"));
  assert.equal((await priceOf(ids.V1)).lineDiscountCents, 0);
  await activate(id);
  const l = await priceOf(ids.V1);
  assert.equal(l.lineTotalCents, 11400);
  // oprirea de urgență (opțională) suspendă aplicarea, fără a schimba nimic în baza de date
  process.env.FAIR_CATALOG_PROMOS_ACTIVATION = "off";
  try {
    assert.equal((await priceOf(ids.V1)).lineDiscountCents, 0);
  } finally {
    delete process.env.FAIR_CATALOG_PROMOS_ACTIVATION;
  }
  // retragerea aprobării: nicio campanie nu se mai aplică, imediat
  await revoke();
  assert.equal((await priceOf(ids.V1)).lineDiscountCents, 0);
  await approve();
  assert.equal((await priceOf(ids.V1)).lineTotalCents, 11400);
  await pause(id);
  ids.promoAll = id;
});

test("prețul promis rămâne după încheierea campaniei: confirmare, finalizare POS, decont vânzător neschimbat (reducere Artfest)", { skip }, async () => {
  await activate(ids.promoAll);
  const s = await submit([{ id: ids.V2, quantity: 2 }]);
  assert.equal(s.reservation.totals.totalCents, 22800);
  // campania se oprește + aprobarea se retrage înainte de confirmare
  await pause(ids.promoAll);
  await revoke();
  assert.equal((await priceOf(ids.V2)).lineDiscountCents, 0, "catalogul nu mai arată reducerea");
  const c = await res.confirmReservation({ id: s.id, body: { setAsideConfirmed: true }, adminId: ids.admin, db: prisma });
  assert.equal(c.reservation.status, "CONFIRMED");
  const prev = await res.previewCheckout({ id: s.id, db: prisma });
  assert.equal(prev.posTotalCents, 22800);
  assert.equal(prev.priceDifference, false);
  const done = await res.checkoutReservation({ id: s.id, body: { paymentMethod: "CASH" }, adminId: ids.admin, db: prisma });
  const sale = await prisma.artfestFairSale.findUnique({ where: { id: done.saleId }, include: { lines: true } });
  assert.equal(sale.totalPaidCents, 22800);
  // reducere suportată de Artfest: vânzătorul primește suma fără reducere
  const line = sale.lines[0];
  assert.equal(line.lineDiscountCents, 1200);
  const normal = await pos.previewSale({ body: { lines: [{ inventoryItemId: ids.V2, quantity: 2 }] }, db: prisma });
  assert.equal(line.vendorNetCents, normal.lines[0].vendorNetCents);
  await approve();
});

test("vânzarea directă din POS NU primește reducerea campaniei", { skip }, async () => {
  await activate(ids.promoAll);
  assert.equal((await priceOf(ids.V1)).lineTotalCents, 11400, "catalogul are reducerea");
  const direct = await pos.createSale({ body: { lines: [{ inventoryItemId: ids.V1, quantity: 1 }], paymentMethod: "CARD" }, idempotencyKey: `pos-p-${Date.now()}`, adminId: ids.admin, db: prisma });
  assert.equal(direct.sale.totalPaidCents, 12000);
  await pause(ids.promoAll);
});

test("campanie suportată de vânzător: acord obligatoriu; decontul vânzătorului scade, Artfest nu suportă nimic", { skip }, async () => {
  const id = await createPromo({ name: "Vânzător 10%", percentBps: 1000, scope: "VENDOR", vendorId: ids.vendor, funding: "VENDOR" });
  await rejects(activate(id), "vendor_consent_required");
  await adminSvc.recordVendorConsent({ id, body: { vendorId: ids.vendor, note: "Acord email 15.12, ora 09:10" }, adminId: ids.admin, db: prisma, env: {} });
  await activate(id);
  const s = await submit([{ id: ids.V1, quantity: 1 }]);
  assert.equal(s.reservation.totals.totalCents, 10800);
  await res.confirmReservation({ id: s.id, body: { setAsideConfirmed: true }, adminId: ids.admin, db: prisma });
  const done = await res.checkoutReservation({ id: s.id, body: { paymentMethod: "CARD" }, adminId: ids.admin, db: prisma });
  const sale = await prisma.artfestFairSale.findUnique({ where: { id: done.saleId }, include: { lines: true } });
  assert.equal(sale.totalPaidCents, 10800);
  assert.equal(sale.lines[0].artfestFundedDiscountCents, 0);
  const normal = await pos.previewSale({ body: { lines: [{ inventoryItemId: ids.V1, quantity: 1 }] }, db: prisma });
  assert.ok(sale.lines[0].vendorNetCents < normal.lines[0].vendorNetCents, "vânzătorul suportă reducerea");
  await pause(id);
});

test("produse selectate + perioadă: doar produsele alese, doar între start și sfârșit; produse străine refuzate", { skip }, async () => {
  await rejects(adminSvc.createPromo({ body: { name: "Greșit", percentBps: 500, scope: "ITEMS", funding: "ARTFEST", itemIds: ["nu-exista"] }, adminId: ids.admin, db: prisma, env: {} }), "invalid_items");
  const start = new Date(Date.now() + 2 * HOUR);
  const end = new Date(Date.now() + 5 * HOUR);
  const id = await createPromo({ name: "Doar cana", percentBps: 500, scope: "ITEMS", funding: "ARTFEST", itemIds: [ids.V2], startsAt: start.toISOString(), endsAt: end.toISOString() });
  await activate(id);
  assert.equal((await priceOf(ids.V2)).lineDiscountCents, 0, "înainte de start");
  const during = new Date(start.getTime() + HOUR);
  const q = async (itemId, now) => {
    cat.invalidateCatalogCache();
    return (await cat.quoteCart({ db: prisma, now, cart: { items: [{ id: itemId, quantity: 1 }], packaging: [] } })).lines[0];
  };
  assert.equal((await q(ids.V2, during)).lineTotalCents, 11400);
  assert.equal((await q(ids.V1, during)).lineDiscountCents, 0, "produs neselectat");
  assert.equal((await q(ids.V2, new Date(end.getTime() + 1000))).lineDiscountCents, 0, "după sfârșit");
  await pause(id);
});

test("simularea financiară: preț normal / redus, sumă vânzător, rest Artfest, cost reducere, pierderi marcate", { skip }, async () => {
  const id = await createPromo({ name: "Proprii 50%", percentBps: 5000, scope: "ARTFEST_OWN", funding: "ARTFEST" });
  const sim = await adminSvc.previewPromo({ id, db: prisma });
  const own = sim.rows.find((r) => r.id === ids.OWN);
  assert.equal(own.normalPriceCents, 2000);
  assert.equal(own.discountedPriceCents, 1000);
  assert.equal(own.vendorCents, 0);
  assert.ok(sim.warnings.some((w) => /rezervărilor online/.test(w)));
  assert.equal(sim.appliesTo, "online_reservations");
  for (const k of ["normalCents", "discountedCents", "vendorCents", "artfestCents", "artfestCostCents", "artfestLossCents", "artfestLossCount"]) assert.ok(k in sim.totals, k);
  await revoke();
});
