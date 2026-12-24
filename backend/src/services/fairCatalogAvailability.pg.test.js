// Test de integrare OPT-IN pe un PostgreSQL LOCAL de test (NICIODATĂ DEV / producție): disponibilitatea
// produselor în catalogul public /cadou, derivată EXCLUSIV din inventarul târgului (regulile POS), cu
// motorul POS real (createSale) și anularea reală a participării (cancelParticipation), ambele nemodificate.
// Plus: vizibilitatea manuală din Admin (individual / în bloc / pe vânzător), cache-ul public, coșul,
// rezervările existente (conflicte semnalate, nu anulate) și eligibilitatea AI. Fără rețea, fără email.
//
// Rulare (bază locală cu schema catalogului + migrația 20261214120000 aplicate):
//   CADOU_PG_URL=postgresql://postgres@127.0.0.1:<port>/<db> node --test --test-concurrency=1 src/services/fairCatalogAvailability.pg.test.js
// Testul ȘTERGE datele târgului din baza indicată; refuză orice URL care nu e local.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";

const PG_URL = process.env.CADOU_PG_URL || "";
const isLocal = /^postgres(ql)?:\/\/[^@]*@(127\.0\.0\.1|localhost):\d+\//.test(PG_URL);
const skip = !PG_URL ? "CADOU_PG_URL nesetat (test opt-in)" : !isLocal ? "CADOU_PG_URL trebuie să fie o bază LOCALĂ de test" : false;

let prisma, cat, res, pos, adminSvc, cancelSvc, ai;
const realFetch = globalThis.fetch;
const ids = {};
const noop = async () => {};
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Bucharest" }).format(new Date());
let phoneSeq = 300000;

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
  cancelSvc = await import("./artfestFairCancellationService.js");
  ai = await import("./fairCatalogAiService.js");
  await seed();
});

after(async () => {
  globalThis.fetch = realFetch;
  if (prisma) await prisma.$disconnect();
});

async function seed() {
  const { ARTFEST_FAIR_KEY } = await import("../config/artfestFair.js");
  await prisma.$executeRawUnsafe(
    `TRUNCATE "ArtfestFairReservationEvent","ArtfestFairReservationLine","ArtfestFairReservation","ArtfestFairCatalogAiSuggestion","ArtfestFairCatalogPromo","ArtfestFairCatalogPackaging","ArtfestFairCatalogItem","ArtfestFairCatalogItemCategory","ArtfestFairCatalogCategory","ArtfestFairCatalogSettings" CASCADE`
  );
  await prisma.$executeRawUnsafe(`TRUNCATE "ArtfestFair" CASCADE`);
  const stamp = Date.now();
  ids.admin = (await prisma.user.create({ data: { email: `admin-av-${stamp}@test.invalid`, role: "ADMIN" } })).id;
  const mkVendor = async (name) => {
    const u = await prisma.user.create({ data: { email: `v-${name.replace(/\W/g, "")}-${stamp}@test.invalid`, role: "VENDOR" } });
    return { user: u, vendor: await prisma.vendor.create({ data: { displayName: name, delivery: [], userId: u.id } }) };
  };
  const a = await mkVendor("Atelier Activ");
  const b = await mkVendor("Atelier Retras");
  ids.vendorA = a.vendor.id;
  ids.vendorB = b.vendor.id;
  const fair = await prisma.artfestFair.create({
    data: { key: ARTFEST_FAIR_KEY, title: "Târgul de Crăciun", city: "Buzău", endsAt: new Date(Date.now() + 10 * 86400000), salesOpen: true, commissionBps: 1000 },
  });
  ids.fair = fair.id;
  const reg = (v) =>
    prisma.artfestFairRegistration.create({
      data: { fairId: fair.id, vendorId: v.vendor.id, submittedByUserId: v.user.id, participationType: "PARTICIPARE_FIZICA", contactName: "X", contactPhone: "0700000000", contactEmail: "x@test.invalid", termsAcceptedAt: new Date(), status: "APPROVED" },
    });
  const regA = await reg(a);
  const regB = await reg(b);
  ids.regB = regB.id;
  let bc = 1;
  const item = (extra) =>
    prisma.artfestFairInventoryItem.create({
      data: { fairId: fair.id, variantKey: `manual:av${bc}`, titleSnapshot: "Produs", priceSnapshotCents: 5000, barcode: afCode(900000 + bc++), declaredQty: 5, status: "RECEIVED", receivedAt: new Date(), ...extra },
    });
  const va = { registrationId: regA.id, vendorId: a.vendor.id, storeNameSnapshot: "Atelier Activ" };
  const vb = { registrationId: regB.id, vendorId: b.vendor.id, storeNameSnapshot: "Atelier Retras" };
  ids.FULL = (await item({ ...va, titleSnapshot: "Cană unicat", receivedQty: 1, availableQty: 1 })).id;
  ids.PART = (await item({ ...va, titleSnapshot: "Set globuri pictate", receivedQty: 3, availableQty: 3 })).id;
  ids.NOTREC = (await item({ ...va, titleSnapshot: "Brățară nerecepționată", status: "SUBMITTED", receivedAt: null })).id;
  // retururile către vânzător: contoarele pe care le lasă returul EXPEDIAT (availableQty scăzut, returnedQty crescut)
  ids.RETFULL = (await item({ ...va, titleSnapshot: "Lumânare returnată", receivedQty: 2, returnedQty: 2, availableQty: 0 })).id;
  ids.RETPART = (await item({ ...va, titleSnapshot: "Săpun parțial returnat", receivedQty: 3, returnedQty: 2, availableQty: 1 })).id;
  ids.BLOCK = (await item({ ...va, titleSnapshot: "Produs blocat", receivedQty: 2, availableQty: 2, saleBlockedAt: new Date(), saleBlockedReason: "verificare" })).id;
  ids.HIDE = (await item({ ...va, titleSnapshot: "Decor ascuns manual", receivedQty: 4, availableQty: 4 })).id;
  ids.RES = (await item({ ...va, titleSnapshot: "Coroniță rezervată", receivedQty: 2, availableQty: 2 })).id;
  // produs manual Artfest (fără vânzător)
  ids.OWN = (await item({ titleSnapshot: "Felicitare Artfest", priceSnapshotCents: 1000, finalPriceCents: 1000, receivedQty: 3, availableQty: 3 })).id;
  // vânzătorul care se retrage: un produs la căsuță, unul încă netrimis
  ids.W1 = (await item({ ...vb, titleSnapshot: "Ie brodată", receivedQty: 2, availableQty: 2 })).id;
  ids.W2 = (await item({ ...vb, titleSnapshot: "Traistă", status: "SUBMITTED", receivedAt: null })).id;

  await prisma.artfestFairInventoryItem.update({ where: { id: ids.NOTREC }, data: { receivedQty: 0, availableQty: 0 } });
  await adminSvc.ensureCatalogSetup({ db: prisma, adminId: ids.admin });
  await adminSvc.updateCatalogSettings({ body: { catalogEnabled: true, reservationsEnabled: true }, adminId: ids.admin, db: prisma });
  cat.invalidateCatalogCache();
}

const publicIds = async () => {
  cat.invalidateCatalogCache();
  const snap = await cat.getPublicCatalog({ db: prisma });
  return new Set(snap.catalog.items.map((i) => i.id));
};
const sell = (inventoryItemId, quantity) =>
  pos.createSale({ body: { lines: [{ inventoryItemId, quantity }], paymentMethod: "CASH" }, idempotencyKey: `pos-av-${inventoryItemId}-${Math.random().toString(36).slice(2)}`, adminId: ids.admin, db: prisma });
const adminRows = async (filter = "all", extra = {}) => (await adminSvc.listCatalogItems({ db: prisma, filter, env: {}, ...extra })).items;
const row = async (id) => (await adminRows()).find((r) => r.id === id);
async function submit(items, extra = {}) {
  const cart = { items, packaging: [] };
  const quote = await cat.quoteCart({ db: prisma, cart });
  return res.submitReservation({
    db: prisma,
    idempotencyKey: `key-${Math.random().toString(36).slice(2)}-${Date.now()}`,
    env: {},
    sendEmail: noop,
    notify: noop,
    body: { ...cart, name: "Client Test", phone: `07${String(phoneSeq++).padStart(8, "0")}`, pickupDate: today(), paymentMethod: "CARD_ON_PICKUP", formStartedAt: Date.now() - 10_000, quoteHash: quote.quoteHash, ...extra },
  });
}
// rezervare nouă refuzată: 409 cu mesaj clar + coșul recalculat (produsul indisponibil), nimic salvat
const refused = async (p) => {
  const before = await prisma.artfestFairReservation.count();
  let err = null;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  assert.ok(err, "rezervarea trebuie refuzată");
  assert.equal(err.status, 409);
  assert.equal(err.code, "cart_changed");
  assert.match(err.message, /Disponibilitatea unor produse s-a modificat/);
  assert.equal(err.payload?.quote?.ok, false, "coșul actualizat e trimis clientului");
  assert.equal(await prisma.artfestFairReservation.count(), before, "nicio rezervare salvată");
};

test("starea inițială: doar produsele recepționate, cu stoc, neblocate apar public; starea fizică e corectă în Admin", { skip }, async () => {
  const ids_ = await publicIds();
  for (const k of ["FULL", "PART", "RETPART", "HIDE", "RES", "OWN", "W1"]) assert.ok(ids_.has(ids[k]), `${k} public`);
  for (const k of ["NOTREC", "RETFULL", "BLOCK", "W2"]) assert.ok(!ids_.has(ids[k]), `${k} NU e public`);
  const s = async (k) => (await row(ids[k])).availability;
  assert.equal(await s("NOTREC"), "not_received");
  assert.equal(await s("RETFULL"), "returned");
  assert.equal(await s("RETPART"), "available");
  assert.equal(await s("BLOCK"), "blocked");
  assert.equal(await s("OWN"), "available");
  // produsul parțial returnat: doar cantitatea rămasă
  cat.invalidateCatalogCache();
  const snap = await cat.getPublicCatalog({ db: prisma });
  assert.equal(snap.catalog.items.find((i) => i.id === ids.RETPART).maxQty, 1);
  const r = await row(ids.PART);
  assert.equal(r.code.startsWith("AF"), true);
  assert.equal(r.vendorName, "Atelier Activ");
  assert.equal(r.availableQty, 3);
});

test("vânzare POS integrală / parțială (motorul POS real): catalogul se actualizează singur, fără Admin", { skip }, async () => {
  // cache-ul public e construit înainte de vânzare
  cat.invalidateCatalogCache();
  const before = await cat.getPublicCatalog({ db: prisma });
  assert.ok(before.catalog.items.some((i) => i.id === ids.FULL));
  await sell(ids.FULL, 1);
  await sell(ids.PART, 1);
  await sell(ids.OWN, 3); // produs manual Artfest: aceeași regulă
  // fără invalidare explicită: verificarea versiunii inventarului (max. 5 s) reconstruiește catalogul
  await new Promise((r) => setTimeout(r, cat.CATALOG_VERSION_CHECK_MS + 200));
  const after = await cat.getPublicCatalog({ db: prisma });
  assert.notEqual(after, before, "snapshot nou după vânzare");
  const items = new Map(after.catalog.items.map((i) => [i.id, i]));
  assert.ok(!items.has(ids.FULL), "vândut integral => dispare");
  assert.ok(!items.has(ids.OWN), "manual vândut integral => dispare");
  assert.equal(items.get(ids.PART).maxQty, 2, "vândut parțial => doar cantitatea rămasă");
  assert.equal((await row(ids.FULL)).availability, "sold_out");
  // linkul direct și coșul
  assert.equal(cat.publicItemDetail(after, ids.FULL), null);
  const q = await cat.quoteCart({ db: prisma, cart: { items: [{ id: ids.FULL, quantity: 1 }, { id: ids.PART, quantity: 3 }], packaging: [] } });
  assert.equal(q.ok, false);
  assert.deepEqual(
    q.problems.map((p) => `${p.reason}:${p.available}`),
    ["unavailable:0", "insufficient_stock:2"]
  );
});

test("ascundere manuală: doar vizibilitatea publică; POS-ul vinde în continuare; rămâne ascuns după vânzare / AI", { skip }, async () => {
  const stockBefore = await prisma.artfestFairInventoryItem.findUnique({ where: { id: ids.HIDE } });
  await adminSvc.setItemsVisibility({ body: { itemIds: [ids.HIDE], hidden: true }, adminId: ids.admin, db: prisma });
  assert.ok(!(await publicIds()).has(ids.HIDE));
  const stockAfter = await prisma.artfestFairInventoryItem.findUnique({ where: { id: ids.HIDE } });
  assert.deepEqual(
    { a: stockAfter.availableQty, s: stockAfter.soldQty, st: stockAfter.status, b: stockAfter.saleBlockedAt },
    { a: stockBefore.availableQty, s: stockBefore.soldQty, st: stockBefore.status, b: stockBefore.saleBlockedAt },
    "inventarul nu se modifică"
  );
  // POS: se vinde normal
  await sell(ids.HIDE, 1);
  const r = await row(ids.HIDE);
  assert.equal(r.hidden, true, "rămâne ascuns după actualizarea stocului");
  assert.equal(r.availability, "available");
  assert.equal(r.aiEligible, false, "AI nu analizează produsele ascunse");
  // clasificarea AI (client fals) nu îl atinge și nu îl reactivează
  await ai.setAiSwitch({ body: { enabled: true }, adminId: ids.admin, db: prisma });
  const out = await ai.classifyItems({ db: prisma, env: { OPENAI_API_KEY: "sk-test-local-only" }, client: { responses: { create: async () => assert.fail("fără apel AI") } }, body: { itemIds: [ids.HIDE, ids.FULL] } });
  assert.deepEqual(out.results.map((x) => x.reason), ["hidden", "not_available"]);
  await ai.setAiSwitch({ body: { enabled: false }, adminId: ids.admin, db: prisma });
  assert.equal((await row(ids.HIDE)).hidden, true);
  // rezervare nouă pentru produs ascuns: refuzată
  await refused(submit([{ id: ids.HIDE, quantity: 1 }]));
  // afișare: din nou public
  await adminSvc.setItemsVisibility({ body: { itemIds: [ids.HIDE], hidden: false }, adminId: ids.admin, db: prisma });
  assert.ok((await publicIds()).has(ids.HIDE));
});

test("„Afișează” pe un produs fără stoc nu îl face public", { skip }, async () => {
  await adminSvc.setItemsVisibility({ body: { itemIds: [ids.FULL, ids.RETFULL, ids.NOTREC], hidden: false }, adminId: ids.admin, db: prisma });
  const p = await publicIds();
  for (const k of ["FULL", "RETFULL", "NOTREC"]) assert.ok(!p.has(ids[k]), k);
});

test("filtre Admin: disponibile, vândute integral, returnate, nerecepționate, ascunse; căutare după cod; filtru vânzător", { skip }, async () => {
  const has = async (filter, k, extra) => (await adminRows(filter, extra)).some((r) => r.id === ids[k]);
  assert.ok(await has("available", "PART"));
  assert.ok(!(await has("available", "FULL")));
  assert.ok(await has("sold_out", "FULL"));
  assert.ok(await has("returned", "RETFULL"));
  assert.ok(await has("not_received", "NOTREC"));
  assert.ok(await has("not_at_booth", "FULL"));
  assert.ok(await has("not_at_booth", "RETFULL"));
  assert.ok(!(await has("not_at_booth", "PART")));
  const code = (await row(ids.PART)).code;
  const byCode = await adminRows("all", { q: code.toLowerCase() });
  assert.deepEqual(byCode.map((r) => r.id), [ids.PART]);
  const own = await adminRows("all", { vendor: "ARTFEST" });
  assert.deepEqual(own.map((r) => r.id), [ids.OWN]);
  const list = await adminSvc.listCatalogItems({ db: prisma, env: {} });
  assert.deepEqual(list.vendors.map((v) => v.name), ["Artfest (stoc propriu)", "Atelier Activ", "Atelier Retras"]);
});

test("rezervare existentă: POS-ul nu vinde bucățile rezervate; stoc scăzut în afara POS => conflict semnalat, rezervarea NU se anulează", { skip }, async () => {
  const s = await submit([{ id: ids.RES, quantity: 2 }]);
  const rid = (await prisma.artfestFairReservation.findUnique({ where: { reference: s.reservation.reference } })).id;
  await res.confirmReservation({ id: rid, body: { setAsideConfirmed: true }, adminId: ids.admin, db: prisma });
  // POS-ul protejează cantitatea rezervată: vânzarea directă e refuzată, stocul neatins
  await assert.rejects(sell(ids.RES, 1), (e) => e.code === "cart_not_sellable" && e.problems[0].reasons.includes("reserved_online"));
  assert.equal((await prisma.artfestFairInventoryItem.findUnique({ where: { id: ids.RES } })).availableQty, 2);
  // stoc redus în afara POS (ex. vânzare dinaintea protecției / corecție de inventar) - doar în baza de test
  await prisma.artfestFairInventoryItem.update({ where: { id: ids.RES }, data: { availableQty: 1, soldQty: 1 } });
  cat.invalidateCatalogCache();
  const conflicts = await res.detectConflicts({ db: prisma, fairId: ids.fair });
  assert.deepEqual(conflicts.map((c) => c.id), [rid]);
  const r = await prisma.artfestFairReservation.findUnique({ where: { id: rid } });
  assert.equal(r.status, "CONFIRMED", "nu se anulează automat");
  assert.equal((await prisma.artfestFairInventoryItem.findUnique({ where: { id: ids.RES } })).availableQty, 1);
  // disponibilul public: 1 fizic − 2 rezervate => rămâne vizibil, „rezervat temporar”, fără posibilitate de rezervare
  cat.invalidateCatalogCache();
  const shown = (await cat.getPublicCatalog({ db: prisma })).catalog.items.find((i) => i.id === ids.RES);
  assert.ok(shown);
  assert.equal(shown.reserved, true);
  assert.equal(shown.maxQty, 0);
});

test("vânzătorul își anulează participarea (serviciul real): produsele dispar din listă, căutare, link, coș; Admin le marchează „în custodie”", { skip }, async () => {
  cat.invalidateCatalogCache();
  const snapBefore = await cat.getPublicCatalog({ db: prisma });
  assert.ok(snapBefore.catalog.items.some((i) => i.id === ids.W1));
  await cancelSvc.cancelParticipation({
    id: ids.regB,
    body: { cause: "VENDOR_REQUEST", reason: "Și-a retras produsele", goodsAlreadyShipped: false },
    idempotencyKey: `cancel-${Date.now()}`,
    adminId: ids.admin,
    db: prisma,
  });
  // fără invalidare: anularea modifică liniile => versiunea se schimbă
  await new Promise((r) => setTimeout(r, cat.CATALOG_VERSION_CHECK_MS + 200));
  const snap = await cat.getPublicCatalog({ db: prisma });
  const items = snap.catalog.items;
  assert.ok(!items.some((i) => i.id === ids.W1), "lista + categorii + destinatari + recomandări (toate derivă din items)");
  assert.ok(!items.some((i) => cat.matchesSearch(i, "ie brodata")), "căutare");
  assert.equal(cat.publicItemDetail(snap, ids.W1), null, "link direct");
  const q = await cat.quoteCart({ db: prisma, cart: { items: [{ id: ids.W1, quantity: 1 }], packaging: [] } });
  assert.equal(q.problems[0].reason, "unavailable");
  await refused(submit([{ id: ids.W1, quantity: 1 }]));
  const w1 = await row(ids.W1);
  assert.equal(w1.availability, "withdrawn");
  assert.equal(w1.stillInCustody, true, "încă fizic la Artfest (returul nu s-a făcut)");
  assert.equal(w1.aiEligible, false);
  assert.ok((await adminRows("in_custody")).some((r) => r.id === ids.W1));
  const vendorB = (await adminSvc.listCatalogItems({ db: prisma, env: {} })).vendors.find((v) => v.key === ids.vendorB);
  assert.equal(vendorB.inCustody, 1);
  // inventarul NU e returnat automat (contoarele rămân)
  const line = await prisma.artfestFairInventoryItem.findUnique({ where: { id: ids.W1 } });
  assert.equal(line.availableQty, 2);
  assert.equal(line.returnedQty, 0);
});

test("ascunde toate produsele unui vânzător: doar ArtfestFairCatalogItem.hidden; inventarul și înscrierea rămân", { skip }, async () => {
  const regBefore = await prisma.artfestFairRegistration.findMany({ where: { fairId: ids.fair }, select: { id: true, status: true }, orderBy: { id: "asc" } });
  const out = await adminSvc.setItemsVisibility({ body: { vendorKey: ids.vendorA, hidden: true }, adminId: ids.admin, db: prisma });
  assert.ok(out.items >= 8);
  const p = await publicIds();
  const aRows = (await adminRows("all", { vendor: ids.vendorA })).map((r) => r.id);
  assert.ok(aRows.every((id) => !p.has(id)), "niciun produs al vânzătorului public");
  assert.ok(aRows.every(Boolean));
  assert.ok((await adminRows("hidden")).length >= aRows.length);
  // un produs al altui vânzător / Artfest nu e atins
  assert.equal((await row(ids.OWN)).hidden, false);
  assert.deepEqual(await prisma.artfestFairRegistration.findMany({ where: { fairId: ids.fair }, select: { id: true, status: true }, orderBy: { id: "asc" } }), regBefore);
  // POS: produsul ascuns se vinde în continuare
  await sell(ids.PART, 1);
  await adminSvc.setItemsVisibility({ body: { vendorKey: ids.vendorA, hidden: false }, adminId: ids.admin, db: prisma });
  assert.ok((await publicIds()).has(ids.PART));
  await assert.rejects(adminSvc.setItemsVisibility({ body: { vendorKey: "inexistent", hidden: true }, adminId: ids.admin, db: prisma }), (e) => e.status === 404);
  await assert.rejects(adminSvc.setItemsVisibility({ body: { itemIds: [ids.PART] }, adminId: ids.admin, db: prisma }), (e) => e.status === 400);
});
