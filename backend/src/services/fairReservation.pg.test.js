// Test de integrare OPT-IN pe un PostgreSQL de test (NICIODATĂ DEV / producție): catalogul public +
// rezervările online + finalizarea prin motorul POS real (createSale, nemodificat).
// Fără rețea: fetch blocat, fără email (sendEmail stub, FAIR_RESERVATION_NOTIFY_EMAIL nesetat).
//
// Rulare (bază goală, cu schema origin/main + migrația 20261213180000 aplicate):
//   CADOU_PG_URL=postgresql://postgres@127.0.0.1:55448/cadou_test node --test --test-concurrency=1 src/services/fairReservation.pg.test.js
// Testul ȘTERGE datele târgului de test din baza indicată; refuză orice URL care nu e local.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";

const PG_URL = process.env.CADOU_PG_URL || "";
const isLocal = /^postgres(ql)?:\/\/[^@]*@(127\.0\.0\.1|localhost):\d+\//.test(PG_URL);
const skip = !PG_URL ? "CADOU_PG_URL nesetat (test opt-in)" : !isLocal ? "CADOU_PG_URL trebuie să fie o bază LOCALĂ de test" : false;

let prisma, cat, res, pos, adminSvc, notifications, routes;
const realFetch = globalThis.fetch;
const sentEmails = [];
const ids = {};
const NOW = () => new Date();
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Bucharest" }).format(new Date());

// cod AF valid (aceeași regulă ca CHECK-ul AFII_barcode_format_chk: AF + 8 caractere din alfabetul fără 0/1/I/L/O/U/Y/Z)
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
  process.env.SMTP_HOST = "127.0.0.1";
  process.env.SMTP_PORT = "1";
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(u)) return realFetch(url, ...[].slice.call(arguments, 1));
    throw new Error(`rețea blocată în test: ${u}`);
  };
  ({ prisma } = await import("../db.js"));
  cat = await import("./fairCatalogService.js");
  res = await import("./fairReservationService.js");
  pos = await import("./artfestFairPosService.js");
  adminSvc = await import("./fairCatalogAdminService.js");
  notifications = await import("./fairReservationNotifications.js");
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
  const admin = await prisma.user.create({ data: { email: `admin-${Date.now()}@test.invalid`, role: "ADMIN" } });
  ids.admin = admin.id;
  const vUser = await prisma.user.create({ data: { email: `vendor-${Date.now()}@test.invalid`, role: "VENDOR" } });
  const vendor = await prisma.vendor.create({ data: { displayName: "Atelier Ștefănescu", delivery: [], userId: vUser.id } });
  const vendor2User = await prisma.user.create({ data: { email: `vendor2-${Date.now()}@test.invalid`, role: "VENDOR" } });
  const vendor2 = await prisma.vendor.create({ data: { displayName: "Retras SRL", delivery: [], userId: vendor2User.id } });
  const type = await prisma.serviceType.upsert({ where: { code: "products" }, create: { code: "products", name: "Produse" }, update: {} });
  const service = await prisma.vendorService.create({ data: { vendorId: vendor.id, typeId: type.id, coverageAreas: [], mediaUrls: [] } });
  const product = await prisma.product.create({
    data: {
      serviceId: service.id,
      title: "Lumânare parfumată",
      description: "<p>Ceară de soia</p>",
      priceCents: 9000,
      images: ["https://cdn.test.invalid/l1.jpg"],
      styleTags: [],
      occasionTags: [],
      category: "home_lumanari-parfumate",
      moderationStatus: "APPROVED",
      isActive: true,
    },
  });
  const endsAt = new Date(Date.now() + 10 * 24 * 3600 * 1000);
  const fair = await prisma.artfestFair.create({ data: { key: ARTFEST_FAIR_KEY, title: "Târgul de Crăciun", city: "Buzău", endsAt, salesOpen: true, commissionBps: 1000 } });
  ids.fair = fair.id;
  const reg = (vendorId, status) =>
    prisma.artfestFairRegistration.create({
      data: { fairId: fair.id, vendorId, submittedByUserId: vUser.id, participationType: "PARTICIPARE_FIZICA", contactName: "X", contactPhone: "0700000000", contactEmail: "x@test.invalid", termsAcceptedAt: new Date(), status },
    });
  const r1 = await reg(vendor.id, "APPROVED");
  const r2 = await reg(vendor2.id, "WITHDRAWN");
  let bc = 1;
  const item = (extra) =>
    prisma.artfestFairInventoryItem.create({
      data: { fairId: fair.id, variantKey: `k${bc}`, titleSnapshot: "Produs", priceSnapshotCents: 10000, barcode: afCode(bc++), declaredQty: 10, status: "RECEIVED", receivedAt: new Date(), ...extra },
    });
  const v = { registrationId: r1.id, vendorId: vendor.id, storeNameSnapshot: "Atelier Ștefănescu" };
  ids.A = (await item({ ...v, productId: product.id, serviceId: service.id, titleSnapshot: "Lumânare parfumată", receivedQty: 3, availableQty: 3 })).id;
  ids.L = (await item({ ...v, productId: product.id, serviceId: service.id, variantKey: "last", titleSnapshot: "Cană unicat", receivedQty: 1, availableQty: 1 })).id;
  ids.P = (await item({ ...v, productId: product.id, serviceId: service.id, variantKey: "partial", titleSnapshot: "Brățară", receivedQty: 2, availableQty: 2, declaredQty: 5 })).id;
  ids.M = (await item({ ...v, variantKey: "manual:1", titleSnapshot: "Ornament manual", priceSnapshotCents: 2000, receivedQty: 4, availableQty: 4 })).id;
  ids.O = (await item({ variantKey: "manual:own1", titleSnapshot: "Felicitare Artfest", priceSnapshotCents: 1500, finalPriceCents: 1500, receivedQty: 10, availableQty: 10 })).id;
  ids.BAG = (await item({ variantKey: "manual:bag", titleSnapshot: "Pungă mică", priceSnapshotCents: 500, finalPriceCents: 500, receivedQty: 50, availableQty: 50 })).id;
  ids.N = (await item({ ...v, productId: product.id, serviceId: service.id, variantKey: "notrecv", status: "SUBMITTED", availableQty: 0 })).id;
  ids.B = (await item({ ...v, productId: product.id, serviceId: service.id, variantKey: "blocked", receivedQty: 2, availableQty: 2, saleBlockedAt: new Date(), saleBlockedReason: "test" })).id;
  ids.S = (await item({ ...v, productId: product.id, serviceId: service.id, variantKey: "soldout", receivedQty: 1, soldQty: 1, availableQty: 0 })).id;
  ids.W = (await item({ registrationId: r2.id, vendorId: vendor2.id, variantKey: "manual:w", titleSnapshot: "Retras", receivedQty: 2, availableQty: 2 })).id;
  // „fără preț” nu poate exista în baza reală (CHECK AFII_price_chk: priceSnapshotCents > 0); acoperit în testul unitar de prețuri

  await adminSvc.ensureCatalogSetup({ db: prisma, adminId: admin.id });
  const bag = await prisma.artfestFairCatalogPackaging.findFirst({ where: { fairId: fair.id, kind: "BAG" }, orderBy: { sortOrder: "asc" } });
  await adminSvc.updatePackaging({ id: bag.id, body: { inventoryItemId: ids.BAG, isActive: true }, adminId: admin.id, db: prisma });
  ids.bagOption = bag.id;
  await adminSvc.updateCatalogSettings({ body: { catalogEnabled: true, reservationsEnabled: true }, adminId: admin.id, db: prisma });
  const cats = await prisma.artfestFairCatalogCategory.findMany({ where: { fairId: fair.id } });
  const bySlug = Object.fromEntries(cats.map((c) => [c.slug, c.id]));
  await adminSvc.assignCategories({ body: { itemIds: [ids.A], categoryIds: [bySlug["lumanari-parfumate"], bySlug["pentru-mama"]] }, adminId: admin.id, db: prisma });
  cat.invalidateCatalogCache();
}

const stubNotify = async () => {};

async function submit(items, { packaging = [], phone = "0712345678", key = null, extra = {} } = {}) {
  const cart = { items, packaging };
  const quote = await cat.quoteCart({ db: prisma, cart });
  return res.submitReservation({
    db: prisma,
    idempotencyKey: key || `key-${Math.random().toString(36).slice(2)}-${Date.now()}`,
    env: {},
    sendEmail: async (x) => sentEmails.push(x),
    notify: stubNotify,
    body: { ...cart, name: "Ana Popescu", phone, pickupDate: today(), paymentMethod: "CASH_ON_PICKUP", formStartedAt: Date.now() - 10_000, quoteHash: quote.quoteHash, ...extra },
  });
}
const resId = async (reference) => (await prisma.artfestFairReservation.findUnique({ where: { reference } })).id;
const rejects = async (p, code) => {
  try {
    await p;
  } catch (e) {
    assert.equal(e.code, code, `${e.code}: ${e.message}`);
    return e;
  }
  assert.fail(`aștepta eroarea ${code}`);
};

test("catalog: include participanți, manuale, Artfest; exclude nerecepționat/blocat/epuizat/retras/fără preț/ambalaj; fără date interne", { skip }, async () => {
  cat.invalidateCatalogCache();
  const snap = await cat.getPublicCatalog({ db: prisma });
  const shown = new Set(snap.catalog.items.map((i) => i.id));
  for (const k of ["A", "L", "P", "M", "O"]) assert.ok(shown.has(ids[k]), `lipsește ${k}`);
  for (const k of ["N", "B", "S", "W", "BAG"]) assert.ok(!shown.has(ids[k]), `nu trebuia ${k}`);
  const a = snap.catalog.items.find((i) => i.id === ids.A);
  assert.equal(a.priceCents, 11000);
  assert.equal(a.creator, "Atelier Ștefănescu");
  assert.deepEqual(a.categories.sort(), ["lumanari-parfumate", "pentru-mama"]);
  assert.deepEqual(snap.catalog.categories.map((c) => c.slug).sort(), ["lumanari-parfumate", "pentru-mama"]);
  assert.equal(snap.catalog.packaging.length, 1);
  assert.equal(snap.catalog.packaging[0].priceCents, 500);
  const json = JSON.stringify(snap.catalog);
  for (const bad of ["priceSnapshotCents", "vendorNet", "commission", "artfestCents", "registrationId", "vendorId", "adminNotes", "barcode", "@test.invalid"]) {
    assert.ok(!json.includes(bad), `expune ${bad}`);
  }
  const detail = cat.publicItemDetail(snap, ids.A);
  assert.equal(detail.description, "Ceară de soia");
  assert.equal(cat.publicItemDetail(snap, ids.B), null);
});

test("trimitere: validări, anti-spam, cotație schimbată, ambalaj separat, idempotență, duplicat", { skip }, async () => {
  const bad = await rejects(submit([{ id: ids.A, quantity: 1 }], { phone: "123" }), "invalid_fields");
  assert.ok(bad.payload.fields.phone);
  await rejects(submit([{ id: ids.A, quantity: 1 }], { extra: { website: "spam" } }), "rejected");
  await rejects(submit([{ id: ids.A, quantity: 1 }], { extra: { formStartedAt: Date.now() } }), "too_fast");
  await rejects(submit([{ id: ids.A, quantity: 1 }], { extra: { quoteHash: "x" } }), "quote_changed");
  await rejects(submit([{ id: ids.A, quantity: 1 }], { extra: { pickupDate: "2099-01-01" } }), "invalid_fields");
  await rejects(submit([], { packaging: [{ id: ids.bagOption, quantity: 1 }] }), "cart_empty");
  await rejects(submit([{ id: ids.A, quantity: 4 }]), "cart_changed");

  const key = "idem-key-0001-abcdef";
  const r1 = await submit([{ id: ids.A, quantity: 2 }], { packaging: [{ id: ids.bagOption, quantity: 2 }], key, phone: "0711111111" });
  assert.equal(r1.replayed, false);
  assert.match(r1.reservation.reference, /^CAD-\d{4}$/);
  assert.deepEqual(r1.reservation.totals, { productsListCents: 22000, productsDiscountCents: 0, productsCents: 22000, bagsCents: 1000, wrapCents: 0, savingsCents: 0, totalCents: 23000 });
  const r2 = await submit([{ id: ids.A, quantity: 2 }], { packaging: [{ id: ids.bagOption, quantity: 2 }], key, phone: "0711111111" });
  assert.equal(r2.replayed, true);
  assert.equal(r2.reservation.reference, r1.reservation.reference);
  const r3 = await submit([{ id: ids.A, quantity: 2 }], { packaging: [{ id: ids.bagOption, quantity: 2 }], phone: "0711111111" });
  assert.equal(r3.duplicate, true);
  assert.equal(await prisma.artfestFairReservation.count({ where: { phoneHash: { not: null }, reference: r1.reservation.reference } }), 1);
  assert.equal(sentEmails.length, 0, "fără FAIR_RESERVATION_NOTIFY_EMAIL nu se trimite nimic");
  // solicitarea ține stocul (max. 12 h) DOAR în disponibilul pentru vânzare; inventarul fizic e neatins
  const a = await prisma.artfestFairInventoryItem.findUnique({ where: { id: ids.A } });
  assert.equal(a.availableQty, 3);
  const left = await cat.quoteCart({ db: prisma, cart: { items: [{ id: ids.A, quantity: 2 }], packaging: [] } });
  assert.equal(left.ok, false);
  assert.equal(left.problems[0].available, 1);
  ids.res1 = await resId(r1.reservation.reference);
});

test("notificări: dedupe per admin, fără date personale, eroarea nu blochează", { skip }, async () => {
  const r = await prisma.artfestFairReservation.findUnique({ where: { id: ids.res1 } });
  await notifications.notifyAdminsAboutReservation({ db: prisma, kind: "new", reservation: r });
  await notifications.notifyAdminsAboutReservation({ db: prisma, kind: "new", reservation: r });
  const rows = await prisma.notification.findMany({ where: { userId: ids.admin } });
  assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify(rows).includes("Ana Popescu") && !JSON.stringify(rows).includes("0711"));
  assert.match(rows[0].link, /section=reservations&reservation=/);
  await notifications.notifyAdminsAboutReservation({ db: prisma, kind: "new", reservation: r, create: async () => { throw new Error("boom"); } });
  const sent = [];
  await notifications.emailAdminAboutReservation({ reservation: r, env: { FAIR_RESERVATION_NOTIFY_EMAIL: "ops@test.invalid" }, send: async (x) => { sent.push(x); throw new Error("smtp down"); } });
  assert.equal(sent.length, 1);
  assert.ok(!JSON.stringify(sent[0]).includes("Ana Popescu"));
});

test("ultima bucată: două solicitări SIMULTANE => doar una trece; confirmarea cere punerea deoparte; produsul rămâne vizibil „rezervat”", { skip }, async () => {
  const results = await Promise.allSettled([
    submit([{ id: ids.L, quantity: 1 }], { phone: "0722222222" }),
    submit([{ id: ids.L, quantity: 1 }], { phone: "0733333333" }),
  ]);
  const ok = results.filter((r) => r.status === "fulfilled");
  const failed = results.filter((r) => r.status === "rejected");
  assert.equal(ok.length, 1, "o singură solicitare pentru ultima bucată");
  assert.equal(failed[0].reason.code, "cart_changed");
  assert.equal(failed[0].reason.payload.quote.problems[0].reason, "reserved");
  const xi = await resId(ok[0].value.reservation.reference);
  await rejects(res.confirmReservation({ id: xi, body: {}, adminId: ids.admin, db: prisma }), "set_aside_required");
  const conf = await res.confirmReservation({ id: xi, body: { setAsideConfirmed: true }, adminId: ids.admin, db: prisma });
  ids.lastConfirmed = conf.reservation.id;
  assert.ok(conf.reservation.pickupDeadlineAt);
  assert.equal(conf.reservation.holdsStock, true);
  // implicit 24 h de la confirmare
  const hours = (new Date(conf.reservation.pickupDeadlineAt) - Date.now()) / 3600000;
  assert.ok(hours > 23 && hours <= 24.01, `termen ${hours} h`);
  // public: produsul rezervat integral RĂMÂNE vizibil, fără posibilitate de rezervare; inventarul e neatins
  cat.invalidateCatalogCache();
  const snap = await cat.getPublicCatalog({ db: prisma });
  const shown = snap.catalog.items.find((i) => i.id === ids.L);
  assert.ok(shown, "produsul rezervat rămâne vizibil");
  assert.equal(shown.reserved, true);
  assert.equal(shown.availability, "reserved");
  assert.equal(shown.maxQty, 0);
  const q = await cat.quoteCart({ db: prisma, cart: { items: [{ id: ids.L, quantity: 1 }], packaging: [] } });
  assert.equal(q.ok, false);
  assert.equal(q.problems[0].reason, "reserved");
  assert.equal((await prisma.artfestFairInventoryItem.findUnique({ where: { id: ids.L } })).availableQty, 1);
});

test("POS: bucățile ținute de o solicitare nu se vând direct; după 12 h fără confirmare se pot vinde => conflict la confirmare", { skip }, async () => {
  const s = await submit([{ id: ids.M, quantity: 4 }], { phone: "0744444444" });
  const sid = await resId(s.reservation.reference);
  const salesBefore = await prisma.artfestFairSale.count();
  const blocked = await rejects(
    pos.createSale({ body: { lines: [{ inventoryItemId: ids.M, quantity: 1 }], paymentMethod: "CASH" }, idempotencyKey: "pos-direct-0001", adminId: ids.admin, db: prisma }),
    "cart_not_sellable"
  );
  assert.ok(blocked.problems[0].reasons.includes("reserved_online"));
  assert.ok(blocked.problems[0].messages.join(" ").includes(s.reservation.reference));
  assert.equal(await prisma.artfestFairSale.count(), salesBefore);
  // 13 h mai târziu: solicitarea neconfirmată nu mai ține stocul => vânzarea directă merge
  const later = new Date(Date.now() + 13 * 3600 * 1000);
  await pos.createSale({ body: { lines: [{ inventoryItemId: ids.M, quantity: 1 }], paymentMethod: "CASH" }, idempotencyKey: "pos-direct-0002", adminId: ids.admin, db: prisma, now: later });
  const e = await rejects(res.confirmReservation({ id: sid, body: { setAsideConfirmed: true }, adminId: ids.admin, db: prisma, now: later }), "availability_conflict");
  assert.equal(e.payload.problems[0].available, 3);
  // Admin modifică cantitatea => „de comunicat clientului”, apoi confirmă
  await res.updateReservation({ id: sid, body: { items: [{ id: ids.M, quantity: 3 }] }, adminId: ids.admin, db: prisma, now: later });
  await rejects(res.confirmReservation({ id: sid, body: { setAsideConfirmed: true }, adminId: ids.admin, db: prisma, now: later }), "change_notice_pending");
  await res.markCustomerNotified({ id: sid, adminId: ids.admin, db: prisma, now: later });
  const c = await res.confirmReservation({ id: sid, body: { setAsideConfirmed: true }, adminId: ids.admin, db: prisma, now: later });
  assert.equal(c.reservation.status, "CONFIRMED");
  assert.equal(c.reservation.revision, 2);
  ids.resM = sid;
});

test("preț modificat înainte de confirmare => quote_changed", { skip }, async () => {
  const s = await submit([{ id: ids.O, quantity: 1 }], { phone: "0755555555" });
  const sid = await resId(s.reservation.reference);
  await prisma.artfestFairInventoryItem.update({ where: { id: ids.O }, data: { finalPriceCents: 1800 } });
  await rejects(res.confirmReservation({ id: sid, body: { setAsideConfirmed: true }, adminId: ids.admin, db: prisma }), "quote_changed");
  await prisma.artfestFairInventoryItem.update({ where: { id: ids.O }, data: { finalPriceCents: 1500 } });
  await rejects(res.rejectReservation({ id: sid, body: {}, adminId: ids.admin, db: prisma }), "reason_required");
  const r = await res.rejectReservation({ id: sid, body: { reason: "Test" }, adminId: ids.admin, db: prisma });
  assert.equal(r.reservation.status, "REJECTED");
});

test("finalizare POS: stoc scăzut o dată, ambalaj încasat o dată, total = rezervare, reîncercare fără a doua vânzare", { skip }, async () => {
  await res.confirmReservation({ id: ids.res1, body: { setAsideConfirmed: true }, adminId: ids.admin, db: prisma });
  await res.markReady({ id: ids.res1, adminId: ids.admin, db: prisma });
  const before = await prisma.artfestFairInventoryItem.findMany({ where: { id: { in: [ids.A, ids.BAG] } } });
  const salesBefore = await prisma.artfestFairSale.count();
  await rejects(res.checkoutReservation({ id: ids.res1, body: { paymentMethod: "ONLINE" }, adminId: ids.admin, db: prisma }), "invalid_payment_method");
  const preview = await res.previewCheckout({ id: ids.res1, db: prisma });
  assert.equal(preview.posTotalCents, 23000);
  assert.equal(preview.priceDifference, false);
  const done = await res.checkoutReservation({ id: ids.res1, body: { paymentMethod: "CARD" }, adminId: ids.admin, db: prisma });
  assert.equal(done.reservation.status, "COMPLETED");
  assert.equal(done.reservation.paymentStatus, "PAID_CARD");
  const sale = await prisma.artfestFairSale.findUnique({ where: { id: done.saleId }, include: { lines: true } });
  assert.equal(sale.totalPaidCents, 23000);
  assert.equal(sale.paymentMethod, "CARD");
  assert.equal(sale.lines.length, 2);
  const after = new Map((await prisma.artfestFairInventoryItem.findMany({ where: { id: { in: [ids.A, ids.BAG] } } })).map((i) => [i.id, i]));
  for (const b of before) assert.equal(after.get(b.id).availableQty, b.availableQty - (b.id === ids.A ? 2 : 2));
  await rejects(res.checkoutReservation({ id: ids.res1, body: { paymentMethod: "CARD" }, adminId: ids.admin, db: prisma }), "already_completed");
  assert.equal(await prisma.artfestFairSale.count(), salesBefore + 1);
  await rejects(res.cancelReservation({ id: ids.res1, body: { reason: "x y z" }, adminId: ids.admin, db: prisma, notify: stubNotify }), "invalid_status");
  // vânzarea POS identică => același răspuns (replay), fără dublare
  const replay = await pos.createSale({ body: { lines: res.posLinesFor(done.reservation.lines.map((l) => ({ line: { ...l, inventoryItemId: l.inventoryItemId }, quantity: l.quantity }))), paymentMethod: "CARD", note: `Rezervare online ${done.reservation.reference}` }, idempotencyKey: `fair-res:${ids.res1}:r1`, adminId: ids.admin, db: prisma });
  assert.equal(replay.replayed, true);
  assert.equal(await prisma.artfestFairSale.count(), salesBefore + 1);
});

test("reconciliere: vânzarea există (legătura a eșuat) => reconcile, fără a doua vânzare", { skip }, async () => {
  const r = await prisma.artfestFairReservation.findUnique({ where: { id: ids.resM }, include: { lines: true } });
  // simulează o finalizare veche (dinaintea legării atomice): vânzarea rezervării creată, legătura lipsă
  const sale = await pos.createSale({
    body: { lines: res.posLinesFor(r.lines.map((l) => ({ line: l, quantity: l.quantity }))), paymentMethod: "CASH", note: "x" },
    idempotencyKey: `fair-res:${r.id}:r${r.revision}`,
    adminId: ids.admin,
    db: prisma,
    reservation: { id: r.id },
  });
  const count = await prisma.artfestFairSale.count();
  await rejects(res.cancelReservation({ id: r.id, body: { reason: "test test" }, adminId: ids.admin, db: prisma, notify: stubNotify }), "sale_exists_reconcile");
  const done = await res.checkoutReservation({ id: r.id, body: { paymentMethod: "CASH" }, adminId: ids.admin, db: prisma });
  assert.equal(done.saleId, sale.sale.id);
  assert.equal(done.saleReplayed, true);
  assert.equal(await prisma.artfestFairSale.count(), count);
  assert.equal((await prisma.artfestFairInventoryItem.findUnique({ where: { id: ids.M } })).availableQty, 0);
});

test("finalizare parțială + anulare + expirare (fără cron)", { skip }, async () => {
  const s = await submit([{ id: ids.P, quantity: 2 }], { phone: "0766666666" });
  const sid = await resId(s.reservation.reference);
  await res.confirmReservation({ id: sid, body: { setAsideConfirmed: true }, adminId: ids.admin, db: prisma });
  const full = await prisma.artfestFairReservation.findUnique({ where: { id: sid }, include: { lines: true } });
  const done = await res.checkoutReservation({ id: sid, body: { paymentMethod: "CASH", lines: [{ lineId: full.lines[0].id, quantity: 1 }] }, adminId: ids.admin, db: prisma });
  assert.equal(done.reservation.completedPartially, true);
  assert.equal(done.reservation.lines[0].completedQty, 1);
  assert.equal((await prisma.artfestFairInventoryItem.findUnique({ where: { id: ids.P } })).availableQty, 1);

  const c = await submit([{ id: ids.O, quantity: 1 }], { phone: "0777777777" });
  const cid = await resId(c.reservation.reference);
  const canceled = await res.cancelReservation({ id: cid, body: { reason: "Clientul a renunțat" }, adminId: ids.admin, db: prisma, notify: stubNotify });
  assert.equal(canceled.reservation.status, "CANCELED");

  const e = await submit([{ id: ids.O, quantity: 2 }], { phone: "0788888888" });
  const eid = await resId(e.reservation.reference);
  const later = new Date(Date.now() + 3 * 24 * 3600 * 1000);
  const list = await res.listReservations({ db: prisma, now: later, notify: stubNotify });
  const expired = await prisma.artfestFairReservation.findUnique({ where: { id: eid } });
  assert.equal(expired.status, "EXPIRED");
  assert.ok(list.counts);
  // confirmarea expirată după termen
  const conf = await prisma.artfestFairReservation.findUnique({ where: { id: ids.lastConfirmed } });
  assert.equal(conf.status, "EXPIRED");
});

test("statistici: rezervările nu sunt vânzări; ambalaje separat; anonimizare doar simulare implicit", { skip }, async () => {
  const st = await res.reservationStats({ db: prisma, fairId: ids.fair });
  assert.ok(st.completed >= 3);
  assert.ok(st.packagingSoldCents >= 1000);
  const dry = await res.anonymizeReservations({ db: prisma, now: new Date(Date.now() + 100 * 24 * 3600 * 1000) });
  assert.equal(dry.dryRun, true);
  assert.ok(dry.count > 0);
  assert.ok(await prisma.artfestFairReservation.count({ where: { customerName: { not: null } } }));
});

test("campanie: activarea blocată fără aprobare; previzualizare calculată ca POS", { skip }, async () => {
  const list = await adminSvc.createPromo({ body: { name: "Reducere 10%", percentBps: 1000, scope: "ALL", funding: "ARTFEST" }, adminId: ids.admin, db: prisma, env: {} });
  const p = list.promos[0];
  await rejects(adminSvc.setPromoStatus({ id: p.id, body: { status: "ACTIVE", previewAcknowledged: true }, adminId: ids.admin, db: prisma, env: {} }), "activation_not_approved");
  const prev = await adminSvc.previewPromo({ id: p.id, db: prisma });
  assert.ok(prev.rows.length > 0);
  assert.ok(prev.warnings.length > 0);
  cat.invalidateCatalogCache();
  const snap = await cat.getPublicCatalog({ db: prisma });
  assert.equal(snap.catalog.hasOffers, false, "nicio campanie activă public");
  await rejects(adminSvc.createPromo({ body: { name: "Greșit", percentBps: 1000, scope: "ARTFEST_OWN", funding: "VENDOR" }, adminId: ids.admin, db: prisma, env: {} }), "invalid_fields");
});

test("rezervări / catalog oprite + încheierea târgului", { skip }, async () => {
  await adminSvc.updateCatalogSettings({ body: { reservationsEnabled: false }, adminId: ids.admin, db: prisma });
  await rejects(submit([{ id: ids.O, quantity: 1 }], { phone: "0799999999" }), "reservations_closed");
  await adminSvc.updateCatalogSettings({ body: { reservationsEnabled: true }, adminId: ids.admin, db: prisma });
  const after = new Date(Date.now() + 11 * 24 * 3600 * 1000);
  const fair = await prisma.artfestFair.findUnique({ where: { id: ids.fair } });
  const settings = await prisma.artfestFairCatalogSettings.findUnique({ where: { fairId: ids.fair } });
  assert.equal(cat.reservationsOpen(settings, fair, after), false);
  await adminSvc.updateCatalogSettings({ body: { catalogEnabled: false, reservationsEnabled: false }, adminId: ids.admin, db: prisma });
  cat.invalidateCatalogCache();
  const snap = await cat.getPublicCatalog({ db: prisma });
  assert.equal(snap.catalog.enabled, false);
  await rejects(adminSvc.updateCatalogSettings({ body: { reservationsEnabled: true }, adminId: ids.admin, db: prisma }), "invalid_fields");
});
