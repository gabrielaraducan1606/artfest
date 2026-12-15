// Test de integrare OPT-IN pe un PostgreSQL LOCAL de test (NICIODATĂ DEV / producție): scenariile de
// lansare pentru rezervări + POS + ambalaje + campanii, cu motorul POS real (createSale, nemodificat).
// Fără rețea, fără email (stub), fără notificări reale.
//
// Rulare (bază locală cu schema + migrația 20261213180000 aplicate):
//   CADOU_PG_URL=postgresql://postgres@127.0.0.1:<port>/<db> node --test --test-concurrency=1 src/services/fairReservationScenarios.pg.test.js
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
let phoneSeq = 100000;
const nextPhone = () => `07${String(phoneSeq++).padStart(8, "0")}`;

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
  delete process.env.FAIR_CATALOG_PROMOS_ACTIVATION;
  if (prisma) await prisma.$disconnect();
});

async function seed() {
  const { ARTFEST_FAIR_KEY } = await import("../config/artfestFair.js");
  await prisma.$executeRawUnsafe(`TRUNCATE "ArtfestFairReservationEvent","ArtfestFairReservationLine","ArtfestFairReservation","ArtfestFairCatalogPromo","ArtfestFairCatalogPackaging","ArtfestFairCatalogItem","ArtfestFairCatalogItemCategory","ArtfestFairCatalogCategory","ArtfestFairCatalogSettings" CASCADE`);
  await prisma.$executeRawUnsafe(`TRUNCATE "ArtfestFair" CASCADE`);
  const stamp = Date.now();
  ids.admin = (await prisma.user.create({ data: { email: `admin-s-${stamp}@test.invalid`, role: "ADMIN" } })).id;
  const vUser = await prisma.user.create({ data: { email: `vendor-s-${stamp}@test.invalid`, role: "VENDOR" } });
  const vendor = await prisma.vendor.create({ data: { displayName: "Atelier Test", delivery: [], userId: vUser.id } });
  ids.vendor = vendor.id;
  const fair = await prisma.artfestFair.create({
    data: { key: ARTFEST_FAIR_KEY, title: "Târgul de Crăciun", city: "Buzău", endsAt: new Date(Date.now() + 10 * 24 * HOUR), salesOpen: true, commissionBps: 1000 },
  });
  ids.fair = fair.id;
  const reg = await prisma.artfestFairRegistration.create({
    data: { fairId: fair.id, vendorId: vendor.id, submittedByUserId: vUser.id, participationType: "PARTICIPARE_FIZICA", contactName: "X", contactPhone: "0700000000", contactEmail: "x@test.invalid", termsAcceptedAt: new Date(), status: "APPROVED" },
  });
  let bc = 1;
  const item = (extra) =>
    prisma.artfestFairInventoryItem.create({
      data: { fairId: fair.id, variantKey: `s${bc}`, titleSnapshot: "Produs", priceSnapshotCents: 10000, barcode: afCode(500000 + bc++), declaredQty: 20, status: "RECEIVED", receivedAt: new Date(), ...extra },
    });
  const v = { registrationId: reg.id, vendorId: vendor.id, storeNameSnapshot: "Atelier Test" };
  ids.LAST = (await item({ ...v, variantKey: "manual:last", titleSnapshot: "Ultima cană", receivedQty: 1, availableQty: 1 })).id;
  ids.POSCONF = (await item({ ...v, variantKey: "manual:posconf", titleSnapshot: "Vândut la casă", receivedQty: 1, availableQty: 1 })).id;
  ids.EXP = (await item({ ...v, variantKey: "manual:exp", titleSnapshot: "Expiră", receivedQty: 1, availableQty: 1 })).id;
  ids.CAN = (await item({ ...v, variantKey: "manual:can", titleSnapshot: "Anulat", receivedQty: 1, availableQty: 1 })).id;
  ids.DBL = (await item({ ...v, variantKey: "manual:dbl", titleSnapshot: "Plată dublă", receivedQty: 2, availableQty: 2 })).id;
  ids.SPAM = (await item({ ...v, variantKey: "manual:spam", titleSnapshot: "Spam", receivedQty: 20, availableQty: 20 })).id;
  ids.PKG = (await item({ ...v, variantKey: "manual:pkg", titleSnapshot: "Cadou cu ambalaj", receivedQty: 5, availableQty: 5 })).id;
  ids.VEN = (await item({ ...v, variantKey: "manual:ven", titleSnapshot: "Reducere vânzător", priceSnapshotCents: 10000, finalPriceCents: 12000, receivedQty: 5, availableQty: 5 })).id;
  const own = (variantKey, titleSnapshot, cents, qty) =>
    item({ variantKey, titleSnapshot, priceSnapshotCents: cents, finalPriceCents: cents, receivedQty: qty, availableQty: qty });
  ids.BAG_S = (await own("manual:bag-s", "Pungă mică de cadou", 500, 50)).id;
  ids.BAG_M = (await own("manual:bag-m", "Pungă medie de cadou", 700, 50)).id;
  ids.BAG_L = (await own("manual:bag-l", "Pungă mare de cadou", 1000, 50)).id;
  // serviciul de împachetare: produs propriu Artfest; „stocul” = capacitatea (câte împachetări pot fi rezervate)
  ids.WRAP = (await own("manual:wrap", "Ambalare în hârtie de cadou, cu fundă", 1000, 200)).id;

  await adminSvc.ensureCatalogSetup({ db: prisma, adminId: ids.admin });
  // exact cum le configurează Admin: cele 3 pungi + împachetarea, fiecare legată de produsul Artfest
  const existing = await prisma.artfestFairCatalogPackaging.findMany({ where: { fairId: fair.id }, orderBy: { sortOrder: "asc" } });
  const byKind = (k) => existing.filter((p) => p.kind === k);
  const [bagS, bagM, bagL] = byKind("BAG");
  const [wrap] = byKind("WRAP");
  const link = async (row, kind, name, itemId) => {
    if (row) return (await adminSvc.updatePackaging({ id: row.id, body: { name, inventoryItemId: itemId, isActive: true }, adminId: ids.admin, db: prisma }), row.id);
    const created = await adminSvc.createPackaging({ body: { kind, name, inventoryItemId: itemId, isActive: true }, adminId: ids.admin, db: prisma });
    return created.id || created.packaging?.id;
  };
  ids.optBagS = await link(bagS, "BAG", "Pungă mică de cadou", ids.BAG_S);
  ids.optBagM = await link(bagM, "BAG", "Pungă medie de cadou", ids.BAG_M);
  ids.optBagL = await link(bagL, "BAG", "Pungă mare de cadou", ids.BAG_L);
  ids.optWrap = await link(wrap, "WRAP", "Ambalare în hârtie de cadou, cu fundă", ids.WRAP);
  await adminSvc.updateCatalogSettings({ body: { catalogEnabled: true, reservationsEnabled: true }, adminId: ids.admin, db: prisma });
  cat.invalidateCatalogCache();
}

async function submit(items, { packaging = [], phone = nextPhone(), key = null, extra = {} } = {}) {
  const cart = { items, packaging };
  const quote = await cat.quoteCart({ db: prisma, cart });
  return res.submitReservation({
    db: prisma,
    idempotencyKey: key || `key-${Math.random().toString(36).slice(2)}-${Date.now()}`,
    env: {},
    sendEmail: noop,
    notify: noop,
    body: { ...cart, name: "Client Test", phone, pickupDate: today(), paymentMethod: "CASH_ON_PICKUP", formStartedAt: Date.now() - 10_000, quoteHash: quote.quoteHash, ...extra },
  });
}
const idOf = async (reference) => (await prisma.artfestFairReservation.findUnique({ where: { reference } })).id;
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

test("ultimul produs: confirmat + pus deoparte => dispare din catalog; al doilea client e refuzat clar", { skip }, async () => {
  const a = await submit([{ id: ids.LAST, quantity: 1 }]);
  // solicitarea NEconfirmată ține stocul (12 h): produsul rămâne vizibil, marcat „rezervat”
  const held = await entry(ids.LAST);
  assert.equal(held.publicAvailable, 0);
  assert.equal(held.reservedOut, true);
  // după 12 h fără confirmare, bucata revine (calculat la citire, fără job)
  assert.equal((await entry(ids.LAST, new Date(Date.now() + 13 * HOUR))).publicAvailable, 1);
  const aid = await idOf(a.reservation.reference);
  await rejects(res.confirmReservation({ id: aid, body: {}, adminId: ids.admin, db: prisma }), "set_aside_required");
  await res.confirmReservation({ id: aid, body: { setAsideConfirmed: true }, adminId: ids.admin, db: prisma });
  const e = await entry(ids.LAST);
  assert.equal(e.publicAvailable, 0);
  assert.equal(e.reservedOut, true);
  // al doilea client: cotația îl marchează indisponibil, trimiterea e refuzată
  const quote = await cat.quoteCart({ db: prisma, cart: { items: [{ id: ids.LAST, quantity: 1 }], packaging: [] } });
  assert.equal(quote.ok, false);
  assert.equal(quote.problems[0].kind, "item");
  assert.equal(quote.problems[0].reason, "reserved");
  const second = await prisma.artfestFairReservation.count();
  await rejects(
    res.submitReservation({
      db: prisma,
      idempotencyKey: `k2-${Date.now()}`,
      env: {},
      sendEmail: noop,
      notify: noop,
      body: { items: [{ id: ids.LAST, quantity: 1 }], packaging: [], name: "Alt Client", phone: nextPhone(), pickupDate: today(), paymentMethod: "CARD_ON_PICKUP", formStartedAt: Date.now() - 10_000, quoteHash: "x" },
    }),
    "cart_changed",
  );
  assert.equal(await prisma.artfestFairReservation.count(), second);
  // Admin: cantitatea rezervată e vizibilă pe linie
  const view = await res.getReservation({ id: aid, db: prisma });
  const line = view.reservation.lines.find((l) => l.inventoryItemId === ids.LAST);
  assert.ok(line.current, "linia are disponibilitatea curentă");
  assert.equal(line.current.freeForThis, 1);
  ids.lastRes = aid;
});

test("POS: produsul pus deoparte NU se vinde altcuiva; doar după eliberarea explicită (motiv + istoric) => rezervarea anulată, vânzarea trece", { skip }, async () => {
  const a = await submit([{ id: ids.POSCONF, quantity: 1 }]);
  const aid = await idOf(a.reservation.reference);
  await res.confirmReservation({ id: aid, body: { setAsideConfirmed: true }, adminId: ids.admin, db: prisma });
  const direct = () => pos.createSale({ body: { lines: [{ inventoryItemId: ids.POSCONF, quantity: 1 }], paymentMethod: "CASH" }, idempotencyKey: `pos-direct-${Math.random()}`, adminId: ids.admin, db: prisma });
  const e = await rejects(direct(), "cart_not_sellable");
  assert.ok(e.problems[0].reasons.includes("reserved_online"));
  assert.equal(e.problems[0].reservations[0].reference, a.reservation.reference);
  assert.equal((await prisma.artfestFairInventoryItem.findUnique({ where: { id: ids.POSCONF } })).availableQty, 1);
  // eliberarea cere motiv
  await rejects(res.releaseReservationItem({ id: aid, body: { inventoryItemId: ids.POSCONF }, adminId: ids.admin, db: prisma, notify: noop }), "reason_required");
  const rel = await res.releaseReservationItem({ id: aid, body: { inventoryItemId: ids.POSCONF, reason: "Clientul nu mai vine, vândut la casă" }, adminId: ids.admin, db: prisma, notify: noop });
  assert.equal(rel.canceled, true);
  assert.equal(rel.reservation.status, "CANCELED");
  const ev = await prisma.artfestFairReservationEvent.findMany({ where: { reservationId: aid, type: "RELEASED_AT_POS" } });
  assert.equal(ev.length, 1);
  // rezervarea anulată nu mai poate fi finalizată (nu rămâne „aparent validă”)
  await rejects(res.checkoutReservation({ id: aid, body: { paymentMethod: "CASH" }, adminId: ids.admin, db: prisma }), "invalid_status");
  await direct();
  assert.equal((await prisma.artfestFairInventoryItem.findUnique({ where: { id: ids.POSCONF } })).availableQty, 0);
  const list = await res.listReservations({ db: prisma, notify: noop });
  assert.ok(!list.maintenance.conflicts.some((c) => c.id === aid));
});

test("termen depășit: cantitatea revine în catalog imediat, chiar fără deschiderea listei Admin; apoi EXPIRED", { skip }, async () => {
  const a = await submit([{ id: ids.EXP, quantity: 1 }]);
  const aid = await idOf(a.reservation.reference);
  const deadline = new Date(Date.now() + 2 * HOUR);
  await res.confirmReservation({ id: aid, body: { setAsideConfirmed: true, pickupDeadlineAt: deadline.toISOString() }, adminId: ids.admin, db: prisma });
  assert.equal((await entry(ids.EXP)).publicAvailable, 0);
  const later = new Date(deadline.getTime() + 60 * 1000);
  // fără listReservations (nimeni nu a deschis Admin): disponibil din nou
  assert.equal((await entry(ids.EXP, later)).publicAvailable, 1);
  assert.equal((await prisma.artfestFairReservation.findUnique({ where: { id: aid } })).status, "CONFIRMED");
  // la deschiderea listei => EXPIRED, fără vânzare, inventarul real neatins
  await res.listReservations({ db: prisma, now: later, notify: noop });
  const r = await prisma.artfestFairReservation.findUnique({ where: { id: aid } });
  assert.equal(r.status, "EXPIRED");
  assert.equal(r.saleId, null);
  assert.equal((await prisma.artfestFairInventoryItem.findUnique({ where: { id: ids.EXP } })).availableQty, 1);
  await rejects(res.checkoutReservation({ id: aid, body: { paymentMethod: "CASH" }, adminId: ids.admin, db: prisma, now: later }), "invalid_status");
});

test("anulare: cantitatea revine imediat în catalog; inventarul real nu e modificat", { skip }, async () => {
  const a = await submit([{ id: ids.CAN, quantity: 1 }]);
  const aid = await idOf(a.reservation.reference);
  await res.confirmReservation({ id: aid, body: { setAsideConfirmed: true }, adminId: ids.admin, db: prisma });
  assert.equal((await entry(ids.CAN)).publicAvailable, 0);
  await res.cancelReservation({ id: aid, body: { reason: "Clientul a renunțat" }, adminId: ids.admin, db: prisma, notify: noop });
  assert.equal((await entry(ids.CAN)).publicAvailable, 1);
  assert.equal((await prisma.artfestFairInventoryItem.findUnique({ where: { id: ids.CAN } })).availableQty, 1);
});

test("plată + eroare de rețea: două finalizări simultane și reîncercarea => o singură vânzare, stoc scăzut o dată", { skip }, async () => {
  const a = await submit([{ id: ids.DBL, quantity: 2 }]);
  const aid = await idOf(a.reservation.reference);
  await res.confirmReservation({ id: aid, body: { setAsideConfirmed: true }, adminId: ids.admin, db: prisma });
  const sales = await prisma.artfestFairSale.count();
  const outcomes = await Promise.allSettled([
    res.checkoutReservation({ id: aid, body: { paymentMethod: "CARD" }, adminId: ids.admin, db: prisma }),
    res.checkoutReservation({ id: aid, body: { paymentMethod: "CARD" }, adminId: ids.admin, db: prisma }),
  ]);
  assert.ok(outcomes.some((o) => o.status === "fulfilled"), JSON.stringify(outcomes.map((o) => o.reason?.code)));
  for (const o of outcomes) if (o.status === "rejected") assert.ok(["already_completed", "invalid_status"].includes(o.reason.code), o.reason.code);
  // „răspunsul s-a pierdut” => Admin apasă din nou (chiar cu altă metodă): fără a doua vânzare
  await rejects(res.checkoutReservation({ id: aid, body: { paymentMethod: "CASH" }, adminId: ids.admin, db: prisma }), "already_completed");
  assert.equal(await prisma.artfestFairSale.count(), sales + 1);
  assert.equal((await prisma.artfestFairInventoryItem.findUnique({ where: { id: ids.DBL } })).availableQty, 0);
  const r = await prisma.artfestFairReservation.findUnique({ where: { id: aid } });
  assert.equal(r.status, "COMPLETED");
  assert.ok(r.saleId);
});

test("spam simultan: plafonul per telefon nu poate fi depășit prin cereri paralele", { skip }, async () => {
  const phone = nextPhone();
  const before = await prisma.artfestFairReservation.count({ where: { status: "PENDING" } });
  // 8 solicitări diferite (cantități diferite => nu sunt duplicate), trimise în paralel
  const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => submit([{ id: ids.SPAM, quantity: i + 1 }], { phone })));
  const ok = results.filter((r) => r.status === "fulfilled" && !r.value.replayed).length;
  const limited = results.filter((r) => r.status === "rejected" && r.reason.code === "too_many_requests").length;
  const { RESERVATION_LIMITS } = await import("../config/artfestFairCatalog.js");
  assert.equal(ok, RESERVATION_LIMITS.maxOpenPerPhone, JSON.stringify(results.map((r) => r.reason?.code || "ok")));
  assert.equal(ok + limited, 8);
  assert.equal(await prisma.artfestFairReservation.count({ where: { status: "PENDING" } }), before + ok);
  // un alt client (alt telefon) nu e blocat de spammer
  const other = await submit([{ id: ids.SPAM, quantity: 1 }]);
  assert.equal(other.replayed, false);
});

test("ambalaje: mai multe pungi + împachetare, cantități, observații, total, fără reducere, POS precompletat, încasare 100% Artfest", { skip }, async () => {
  await adminSvc.setPromosApproval({ body: { approved: true, previousPriceRulesReviewed: true, financialRulesReviewed: true, note: "Aprobare de test (bază locală)" }, adminId: ids.admin, db: prisma, env: {} });
  try {
    // campanie Artfest -10% pe TOT catalogul: NU se aplică ambalajelor
    const created = await adminSvc.createPromo({ body: { name: "Test -10%", percentBps: 1000, scope: "ALL", funding: "ARTFEST" }, adminId: ids.admin, db: prisma });
    const promoId = (created.promos || []).find((p) => p.name === "Test -10%").id;
    await rejects(adminSvc.setPromoStatus({ id: promoId, body: { status: "ACTIVE" }, adminId: ids.admin, db: prisma }), "preview_required");
    // -10% suportat de Artfest pe tot catalogul => la unele produse Artfest pierde bani: activarea e blocată...
    const loss = await rejects(adminSvc.setPromoStatus({ id: promoId, body: { status: "ACTIVE", previewAcknowledged: true }, adminId: ids.admin, db: prisma }), "artfest_loss");
    assert.ok(loss.payload.artfestLossCents > 0 && loss.payload.rows.length === loss.payload.artfestLossCount);
    await rejects(adminSvc.setPromoStatus({ id: promoId, body: { status: "ACTIVE", previewAcknowledged: true, artfestLossAcknowledgedCents: loss.payload.artfestLossCents - 1 }, adminId: ids.admin, db: prisma }), "artfest_loss");
    // ...și se activează doar cu confirmarea EXACTĂ a pierderii afișate în simulare
    await adminSvc.setPromoStatus({ id: promoId, body: { status: "ACTIVE", previewAcknowledged: true, artfestLossAcknowledgedCents: loss.payload.artfestLossCents }, adminId: ids.admin, db: prisma });

    // pungile NU apar ca produse în catalog (doar în secțiunea de ambalare)
    const catalog = await cat.loadCatalogData({ db: prisma, scope: "public" });
    for (const bagId of [ids.BAG_S, ids.BAG_M, ids.BAG_L, ids.WRAP]) {
      const e = catalog.entries.find((x) => x.item.id === bagId);
      assert.ok(!e || !e.visible, "ambalajul nu e listat ca produs");
    }

    const cart = {
      items: [{ id: ids.PKG, quantity: 2 }],
      packaging: [
        { id: ids.optBagS, quantity: 1 },
        { id: ids.optBagM, quantity: 2 },
        { id: ids.optBagL, quantity: 1 },
        { id: ids.optWrap, quantity: 2 },
      ],
    };
    const quote = await cat.quoteCart({ db: prisma, cart });
    assert.equal(quote.ok, true, JSON.stringify(quote.problems));
    const product = quote.lines.find((l) => l.kind === "PRODUCT");
    assert.ok(product.lineDiscountCents > 0, "produsul primește campania");
    for (const l of quote.lines.filter((x) => x.kind === "PACKAGING")) assert.equal(l.lineDiscountCents, 0, "ambalajul fără reducere");
    assert.equal(quote.totals.bagsCents, 500 + 2 * 700 + 1000);
    assert.equal(quote.totals.wrapCents, 2 * 1000);
    assert.equal(quote.totals.totalCents, product.lineTotalCents + 2900 + 2000);

    const s = await res.submitReservation({
      db: prisma,
      idempotencyKey: `pkg-${Date.now()}`,
      env: {},
      sendEmail: noop,
      notify: noop,
      body: { ...cart, name: "Client Ambalaj", phone: nextPhone(), pickupDate: today(), paymentMethod: "CARD_ON_PICKUP", wrapNotes: "Fiecare separat, fundă roșie", formStartedAt: Date.now() - 10_000, quoteHash: quote.quoteHash },
    });
    const rid = await idOf(s.reservation.reference);
    const stored = await prisma.artfestFairReservation.findUnique({ where: { id: rid }, include: { lines: true } });
    assert.equal(stored.wrapNotes, "Fiecare separat, fundă roșie");
    assert.equal(stored.totalCents, quote.totals.totalCents);
    assert.equal(stored.lines.length, 5);

    await res.confirmReservation({ id: rid, body: { setAsideConfirmed: true }, adminId: ids.admin, db: prisma });
    const preview = await res.previewCheckout({ id: rid, db: prisma });
    assert.equal(preview.posTotalCents, stored.totalCents, "POS precompletat = totalul rezervării");
    const vendorItem = await prisma.artfestFairInventoryItem.findUnique({ where: { id: ids.PKG } });
    const done = await res.checkoutReservation({ id: rid, body: { paymentMethod: "CARD", artfestCostConfirmed: true }, adminId: ids.admin, db: prisma });
    const sale = await prisma.artfestFairSale.findUnique({ where: { id: done.saleId }, include: { lines: true } });
    assert.equal(sale.totalPaidCents, stored.totalCents);
    const pkgItemIds = new Set([ids.BAG_S, ids.BAG_M, ids.BAG_L, ids.WRAP]);
    for (const l of sale.lines) {
      if (pkgItemIds.has(l.inventoryItemId)) {
        assert.equal(l.vendorId, null, "ambalaj = Artfest");
        assert.equal(l.vendorNetCents, 0, "nimic către vânzători din ambalaje");
        assert.equal(l.commissionCents, l.lineGrossCents, "încasarea integrală la Artfest");
        assert.equal(l.lineDiscountCents, 0);
      } else {
        assert.equal(l.vendorId, vendorItem.vendorId);
        // reducere Artfest: vânzătorul primește suma de bază (fără reducere)
        assert.equal(l.vendorNetCents, 2 * 10000);
      }
    }
    // stocurile: produs -2, pungi -1/-2/-1, împachetare (capacitate) -2
    const after = Object.fromEntries((await prisma.artfestFairInventoryItem.findMany({ where: { id: { in: [ids.PKG, ...pkgItemIds] } } })).map((i) => [i.id, i.availableQty]));
    assert.deepEqual([after[ids.PKG], after[ids.BAG_S], after[ids.BAG_M], after[ids.BAG_L], after[ids.WRAP]], [3, 49, 48, 49, 198]);
    await adminSvc.setPromoStatus({ id: promoId, body: { status: "PAUSED" }, adminId: ids.admin, db: prisma });
  } finally {
    await adminSvc.setPromosApproval({ body: { approved: false }, adminId: ids.admin, db: prisma, env: {} });
    cat.invalidateCatalogCache();
  }
});

test("campanie suportată de vânzător (cu acord): totalul rezervării = vânzarea POS; fără acord nu se aplică", { skip }, async () => {
  await adminSvc.setPromosApproval({ body: { approved: true, previousPriceRulesReviewed: true, financialRulesReviewed: true, note: "Aprobare de test (bază locală)" }, adminId: ids.admin, db: prisma, env: {} });
  try {
    const created = await adminSvc.createPromo({ body: { name: "Vânzător -5%", percentBps: 500, scope: "VENDOR", vendorId: ids.vendor, funding: "VENDOR" }, adminId: ids.admin, db: prisma });
    const promoId = (created.promos || []).find((p) => p.name === "Vânzător -5%").id;
    // fără niciun acord înregistrat, activarea e refuzată (nu s-ar aplica nimănui); prețul rămâne normal
    await rejects(adminSvc.setPromoStatus({ id: promoId, body: { status: "ACTIVE", previewAcknowledged: true }, adminId: ids.admin, db: prisma }), "vendor_consent_required");
    cat.invalidateCatalogCache();
    const noConsent = await cat.quoteCart({ db: prisma, cart: { items: [{ id: ids.VEN, quantity: 1 }], packaging: [] } });
    assert.equal(noConsent.lines[0].lineDiscountCents, 0, "fără acordul vânzătorului: preț normal");
    await adminSvc.recordVendorConsent({ id: promoId, body: { vendorId: ids.vendor, note: "Acord email 14.12, ora 10:20" }, adminId: ids.admin, db: prisma });
    await adminSvc.setPromoStatus({ id: promoId, body: { status: "ACTIVE", previewAcknowledged: true }, adminId: ids.admin, db: prisma });
    cat.invalidateCatalogCache();
    const quote = await cat.quoteCart({ db: prisma, cart: { items: [{ id: ids.VEN, quantity: 1 }], packaging: [] } });
    assert.equal(quote.lines[0].lineTotalCents, 11400);
    const s = await res.submitReservation({
      db: prisma,
      idempotencyKey: `ven-${Date.now()}`,
      env: {},
      sendEmail: noop,
      notify: noop,
      body: { items: [{ id: ids.VEN, quantity: 1 }], packaging: [], name: "Client Reducere", phone: nextPhone(), pickupDate: today(), paymentMethod: "CASH_ON_PICKUP", formStartedAt: Date.now() - 10_000, quoteHash: quote.quoteHash },
    });
    const rid = await idOf(s.reservation.reference);
    await res.confirmReservation({ id: rid, body: { setAsideConfirmed: true }, adminId: ids.admin, db: prisma });
    const done = await res.checkoutReservation({ id: rid, body: { paymentMethod: "CASH" }, adminId: ids.admin, db: prisma });
    const sale = await prisma.artfestFairSale.findUnique({ where: { id: done.saleId }, include: { lines: true } });
    assert.equal(sale.totalPaidCents, 11400);
    assert.equal(sale.lines[0].effectiveUnitPriceCents, 11400);
    await adminSvc.setPromoStatus({ id: promoId, body: { status: "PAUSED" }, adminId: ids.admin, db: prisma });
  } finally {
    await adminSvc.setPromosApproval({ body: { approved: false }, adminId: ids.admin, db: prisma, env: {} });
    cat.invalidateCatalogCache();
  }
});

test("catalogul public: 1500 de produse, cereri simultane => o singură interogare (cache), memorie mică", { skip }, async () => {
  const rows = Array.from({ length: 1500 }, (_, i) => ({
    fairId: ids.fair,
    variantKey: `manual:bulk${i}`,
    titleSnapshot: `Produs handmade numărul ${i} cu un titlu de lungime obișnuită`,
    priceSnapshotCents: 5000 + i,
    finalPriceCents: 5000 + i,
    barcode: afCode(700000 + i),
    declaredQty: 3,
    receivedQty: 3,
    availableQty: 3,
    status: "RECEIVED",
    receivedAt: new Date(),
    imageUrlSnapshot: `https://cdn.test.invalid/p${i}.jpg`,
  }));
  await prisma.artfestFairInventoryItem.createMany({ data: rows });
  cat.invalidateCatalogCache();
  global.gc?.();
  const heapBefore = process.memoryUsage().heapUsed;
  let queries = 0;
  const spy = new Proxy(prisma, {
    get(target, prop) {
      if (prop === "artfestFairInventoryItem") {
        return new Proxy(target.artfestFairInventoryItem, { get: (t, p) => (p === "findMany" ? (...a) => (queries++, t.findMany(...a)) : t[p]) });
      }
      return target[prop];
    },
  });
  const t0 = Date.now();
  const all = await Promise.all(Array.from({ length: 50 }, () => cat.getPublicCatalog({ db: spy })));
  const ms = Date.now() - t0;
  assert.equal(queries, 1, "50 de cereri simultane => o singură încărcare");
  assert.ok(all.every((x) => x === all[0]), "același obiect partajat din cache");
  // ce primește browserul = proiecția publică (fără datele interne din cache)
  const bytes = Buffer.byteLength(JSON.stringify(all[0].catalog));
  const heapDelta = process.memoryUsage().heapUsed - heapBefore;
  console.log(`[perf] 1500+ produse: ${ms} ms, răspuns ${Math.round(bytes / 1024)} KB, heap +${Math.round(heapDelta / 1024 / 1024)} MB`);
  assert.ok(bytes < 1024 * 1024, `răspuns ${bytes} B`);
  assert.ok(!JSON.stringify(all[0].catalog).includes("registrationId"), "fără date interne în răspuns");
});
