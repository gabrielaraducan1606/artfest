// Test de integrare OPT-IN pe un PostgreSQL LOCAL de test (NICIODATĂ DEV / producție): editorul de
// prezentare al catalogului /cadou (denumire / descriere / galerie doar pentru catalog). Verifică:
// afișarea publică + coș + căutare, validările (gazde, limită 12, duplicate, câmpuri interzise),
// revenirea la original, inventarul și înscrierea neatinse, AI-ul (amprentă nouă, fără apel automat),
// regulile de disponibilitate / ascundere păstrate. Fără rețea, fără email, fără OpenAI.
//
// Rulare (bază locală cu schema catalogului + migrațiile 20261214120000 și 20261214130000 aplicate):
//   CADOU_PG_URL=postgresql://postgres@127.0.0.1:<port>/<db> node --test --test-concurrency=1 src/services/fairCatalogPresentation.pg.test.js

import { test, before, after } from "node:test";
import assert from "node:assert/strict";

const PG_URL = process.env.CADOU_PG_URL || "";
const isLocal = /^postgres(ql)?:\/\/[^@]*@(127\.0\.0\.1|localhost):\d+\//.test(PG_URL);
const skip = !PG_URL ? "CADOU_PG_URL nesetat (test opt-in)" : !isLocal ? "CADOU_PG_URL trebuie să fie o bază LOCALĂ de test" : false;

const R2 = "https://media.test.invalid";
const ENV = { R2_PUBLIC_BASE_URL: R2 };
let prisma, cat, adminSvc, ai;
const realFetch = globalThis.fetch;
const ids = {};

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
  globalThis.fetch = async (url) => {
    throw new Error(`rețea blocată în test: ${String(url)}`);
  };
  ({ prisma } = await import("../db.js"));
  cat = await import("./fairCatalogService.js");
  adminSvc = await import("./fairCatalogAdminService.js");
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
  ids.admin = (await prisma.user.create({ data: { email: `admin-pr-${stamp}@test.invalid`, role: "ADMIN" } })).id;
  const u = await prisma.user.create({ data: { email: `v-pr-${stamp}@test.invalid`, role: "VENDOR" } });
  const vendor = await prisma.vendor.create({ data: { displayName: "Atelier Prezentare", delivery: [], userId: u.id } });
  const fair = await prisma.artfestFair.create({
    data: { key: ARTFEST_FAIR_KEY, title: "Târgul de Crăciun", city: "Buzău", endsAt: new Date(Date.now() + 10 * 86400000), salesOpen: true, commissionBps: 1000 },
  });
  ids.fair = fair.id;
  const reg = await prisma.artfestFairRegistration.create({
    data: { fairId: fair.id, vendorId: vendor.id, submittedByUserId: u.id, participationType: "PARTICIPARE_FIZICA", contactName: "X", contactPhone: "0700000000", contactEmail: "x@test.invalid", termsAcceptedAt: new Date(), status: "APPROVED" },
  });
  let bc = 1;
  const item = (extra) =>
    prisma.artfestFairInventoryItem.create({
      data: { fairId: fair.id, registrationId: reg.id, vendorId: vendor.id, storeNameSnapshot: "Atelier Prezentare", variantKey: `manual:pr${bc}`, priceSnapshotCents: 6000, barcode: afCode(950000 + bc++), declaredQty: 3, receivedQty: 3, availableQty: 3, status: "RECEIVED", receivedAt: new Date(), ...extra },
    });
  ids.A = (await item({ titleSnapshot: "Glob pictat manual", variantLabel: "roșu", imageUrlSnapshot: "https://cdn.vendor.invalid/glob.jpg" })).id;
  ids.B = (await item({ titleSnapshot: "Lumânare", imageUrlSnapshot: "https://cdn.vendor.invalid/lum.jpg" })).id;
  ids.SOLD = (await item({ titleSnapshot: "Vândut", receivedQty: 1, soldQty: 1, availableQty: 0 })).id;
  await adminSvc.ensureCatalogSetup({ db: prisma, adminId: ids.admin });
  await adminSvc.updateCatalogSettings({ body: { catalogEnabled: true, reservationsEnabled: true }, adminId: ids.admin, db: prisma });
  cat.invalidateCatalogCache();
}

const put = (id, body) => adminSvc.updateItemPresentation({ id, body, adminId: ids.admin, db: prisma, env: ENV });
const snap = async () => {
  cat.invalidateCatalogCache();
  return cat.getPublicCatalog({ db: prisma });
};
const pub = async (id) => (await snap()).catalog.items.find((i) => i.id === id) || null;
const aiHash = async (id) => {
  const data = await cat.loadCatalogData({ db: prisma, scope: "admin", itemIds: [id] });
  return ai.inputHashOf(ai.itemAiInput(data, data.entries[0], { env: {} }));
};
const invRow = (id) => prisma.artfestFairInventoryItem.findUnique({ where: { id } });

test("citire: originalele (denumire + variantă, fotografii) și contextul needitabil", { skip }, async () => {
  const { item } = await adminSvc.getItemPresentation({ id: ids.A, db: prisma });
  assert.equal(item.original.title, "Glob pictat manual – roșu");
  assert.deepEqual(item.original.images, ["https://cdn.vendor.invalid/glob.jpg"]);
  assert.equal(item.custom.title, "");
  assert.deepEqual(item.custom.images, []);
  assert.ok(item.code.startsWith("AF"));
  assert.equal(item.vendorName, "Atelier Prezentare");
  assert.equal(item.limits.photos, 12);
});

test("salvare: catalogul public, detaliile, căutarea și coșul folosesc prezentarea; inventarul rămâne neatins", { skip }, async () => {
  const before = await invRow(ids.A);
  const hashBefore = await aiHash(ids.A);
  const hashB = await aiHash(ids.B);
  // utilizarea AI înregistrată (alte teste pe aceeași bază pot lăsa rânduri; contează să NU crească)
  const aiUsage = () =>
    prisma.aiUsageDaily.aggregate({ where: { feature: "fair_catalog_classify" }, _sum: { requests: true } }).then((x) => x._sum.requests || 0);
  const usageBefore = await aiUsage();
  const imgs = [`${R2}/fair/nou-1.jpg`, "https://cdn.vendor.invalid/glob.jpg", `${R2}/fair/nou-2.jpg`, `${R2}/fair/nou-1.jpg`];
  const r = await put(ids.A, { title: "  Glob de Crăciun   pictat  ", description: "Pictat de mână.\nCadou perfect.", images: imgs });
  assert.deepEqual(r.item.custom.images, [`${R2}/fair/nou-1.jpg`, "https://cdn.vendor.invalid/glob.jpg", `${R2}/fair/nou-2.jpg`], "duplicatele eliminate, ordinea păstrată");
  const s = await snap();
  const p = s.catalog.items.find((i) => i.id === ids.A);
  assert.equal(p.title, "Glob de Crăciun pictat");
  assert.equal(p.image, `${R2}/fair/nou-1.jpg`, "prima = fotografia principală");
  assert.equal(p.imageCount, 3);
  const d = cat.publicItemDetail(s, ids.A);
  assert.equal(d.description, "Pictat de mână.\nCadou perfect.");
  assert.deepEqual(d.images, r.item.custom.images);
  assert.ok(cat.matchesSearch(p, "glob de craciun"));
  const q = await cat.quoteCart({ db: prisma, cart: { items: [{ id: ids.A, quantity: 1 }], packaging: [] } });
  assert.equal(q.lines[0].title, "Glob de Crăciun pictat");
  assert.equal(q.lines[0].image, `${R2}/fair/nou-1.jpg`);
  // inventarul: preț, stoc, cod, vânzător, titlu, fotografie - identice
  const after = await invRow(ids.A);
  for (const k of ["priceSnapshotCents", "finalPriceCents", "availableQty", "soldQty", "barcode", "vendorId", "registrationId", "titleSnapshot", "imageUrlSnapshot", "status"]) assert.deepEqual(after[k], before[k], k);
  // AI: produsul editat are amprentă nouă (=> „modificat”), celelalte nu; niciun apel AI declanșat
  assert.notEqual(await aiHash(ids.A), hashBefore);
  assert.equal(await aiHash(ids.B), hashB);
  const data = await cat.loadCatalogData({ db: prisma, scope: "admin", itemIds: [ids.A] });
  const input = ai.itemAiInput(data, data.entries[0], { env: {} });
  assert.equal(input.title, "Glob de Crăciun pictat");
  assert.equal(input.variant, null);
  assert.equal(input.description, "Pictat de mână.\nCadou perfect.");
  assert.equal(await aiUsage(), usageBefore, "salvarea nu declanșează niciun apel AI");
  const row = (await adminSvc.listCatalogItems({ db: prisma, env: {}, q: "glob de" })).items[0];
  assert.equal(row.customized, true);
  assert.equal(row.originalTitle, "Glob pictat manual – roșu");
});

test("validări: gazdă străină, peste 12, adrese nesigure, câmpuri interzise (preț / stoc / vânzător)", { skip }, async () => {
  const code = async (p) => {
    try {
      await p;
    } catch (e) {
      return `${e.status}:${e.code}:${Object.keys(e.payload?.fields || {}).join(",")}`;
    }
    return "ok";
  };
  assert.equal(await code(put(ids.B, { images: ["https://evil.invalid/x.jpg"] })), "400:invalid_fields:images");
  assert.equal(await code(put(ids.B, { images: ["http://media.test.invalid/x.jpg"] })), "400:invalid_fields:images");
  assert.equal(await code(put(ids.B, { images: Array.from({ length: 13 }, (_, i) => `${R2}/f/${i}.jpg`) })), "400:invalid_fields:images");
  assert.equal(await code(put(ids.B, { title: "x".repeat(201) })), "400:invalid_fields:title");
  assert.equal(await code(put(ids.B, { priceCents: 1, availableQty: 99 })), "400:invalid_fields:priceCents,availableQty");
  assert.equal(await code(put(ids.B, { vendorId: "alt" })), "400:invalid_fields:vendorId");
  assert.equal(await code(put("inexistent", { title: "x" })), "404:item_not_found:");
  assert.equal(await code(put(ids.B, { images: Array.from({ length: 12 }, (_, i) => `${R2}/f/${i}.jpg`) })), "ok", "exact 12 e permis");
});

test("revenire la original: denumire, descriere, fotografii", { skip }, async () => {
  await put(ids.A, { reset: true });
  const p = await pub(ids.A);
  assert.equal(p.title, "Glob pictat manual – roșu");
  assert.equal(p.image, "https://cdn.vendor.invalid/glob.jpg");
  const row = await prisma.artfestFairCatalogItem.findUnique({ where: { inventoryItemId: ids.A } });
  assert.deepEqual({ t: row.titleOverride, d: row.descriptionOverride, i: row.extraImageUrls, u: row.imageUrl }, { t: null, d: null, i: [], u: null });
  // aceeași galerie ca originalele + denumirea originală => nimic personalizat
  await put(ids.A, { title: "Glob pictat manual – roșu", images: ["https://cdn.vendor.invalid/glob.jpg"] });
  const row2 = await prisma.artfestFairCatalogItem.findUnique({ where: { inventoryItemId: ids.A } });
  assert.deepEqual({ t: row2.titleOverride, i: row2.extraImageUrls }, { t: null, i: [] });
});

test("regulile de disponibilitate / ascundere rămân: editarea nu publică un produs vândut sau ascuns", { skip }, async () => {
  await put(ids.SOLD, { title: "Titlu nou", images: [`${R2}/f/sold.jpg`] });
  assert.equal(await pub(ids.SOLD), null, "vândut integral => tot nepublic");
  await adminSvc.setItemsVisibility({ body: { itemIds: [ids.B], hidden: true }, adminId: ids.admin, db: prisma });
  await put(ids.B, { title: "Lumânare de Crăciun" });
  assert.equal(await pub(ids.B), null, "ascuns manual => rămâne ascuns după editare");
  const row = await prisma.artfestFairCatalogItem.findUnique({ where: { inventoryItemId: ids.B } });
  assert.equal(row.hidden, true);
});
