// src/services/launchOffer.pg.test.js
//
// Locurile ofertei de lansare Pro pe PostgreSQL REAL: zăvorul (pg_advisory_xact_lock) ține limita de locuri
// la cereri simultane, ceea ce baza simulată din subscriptionBilling.e2e.test.js nu poate dovedi.
//
// OPT-IN: rulează doar cu LAUNCH_OFFER_PG_URL spre o bază LOCALĂ de test (host 127.0.0.1 / localhost, numele
// bazei conține „test”), cu schema completă aplicată. Altfel se sare. Fără Stripe și fără rețea: se
// testează direct funcțiile de rezervare / confirmare / eliberare folosite de checkout și de webhook.
//
//   LAUNCH_OFFER_PG_URL=postgresql://postgres@127.0.0.1:55443/offer_test \
//   node --test --test-concurrency=1 src/services/launchOffer.pg.test.js

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

const URL_ = process.env.LAUNCH_OFFER_PG_URL || "";
const safe = (() => {
  try {
    const u = new URL(URL_);
    return ["127.0.0.1", "localhost"].includes(u.hostname) && /test/i.test(u.pathname);
  } catch {
    return false;
  }
})();

Object.assign(process.env, {
  DATABASE_URL: safe ? URL_ : "postgresql://test:test@127.0.0.1:5/x",
  DIRECT_URL: safe ? URL_ : "postgresql://test:test@127.0.0.1:5/x",
  NODE_ENV: "test",
});

const skip = safe ? false : "LAUNCH_OFFER_PG_URL lipsește sau nu e o bază locală de test";
const PREFIX = "offer-pg-test-";
const DAY = 86400000;

let db;
let offer; // services/launchOffer.js
let LAUNCH_OFFER;
let planId;

const vendorId = (i) => `${PREFIX}vendor-${i}`;

async function cleanup() {
  await db.subscriptionOfferClaim.deleteMany({ where: { vendorId: { startsWith: PREFIX } } });
  await db.vendorSubscription.deleteMany({ where: { vendorId: { startsWith: PREFIX } } });
  await db.vendorBilling.deleteMany({ where: { vendorId: { startsWith: PREFIX } } });
  await db.vendor.deleteMany({ where: { id: { startsWith: PREFIX } } });
}

async function setOffer(maxClaims, enabled = true) {
  await db.subscriptionOffer.upsert({
    where: { code: LAUNCH_OFFER.code },
    create: { code: LAUNCH_OFFER.code, enabled, maxClaims, endsAt: null },
    update: { enabled, maxClaims, endsAt: null },
  });
}

/** Ca openPendingRow din stripe.subscriptions.js: rândul pending + rezervarea, în aceeași tranzacție. */
function tryReserve(i, now = new Date()) {
  return db.$transaction(
    async (tx) => {
      const pending = await tx.vendorSubscription.create({
        data: { vendorId: vendorId(i), planId, status: "pending", startAt: now, endAt: new Date(now.getTime() + 31 * 60000) },
      });
      const reserved = await offer.reserveOffer(tx, { vendorId: vendorId(i), vendorSubscriptionId: pending.id, now });
      return { reserved, pendingId: pending.id };
    },
    { timeout: 60000, maxWait: 60000 }
  );
}

const statuses = async () =>
  Object.fromEntries(
    (await db.subscriptionOfferClaim.findMany({ where: { vendorId: { startsWith: PREFIX } } })).map((c) => [c.vendorId, c.status])
  );
const count = (map, status) => Object.values(map).filter((s) => s === status).length;

before(async () => {
  if (skip) return;
  const { PrismaClient } = await import("@prisma/client");
  db = new PrismaClient({ datasources: { db: { url: URL_ } } });
  offer = await import("./launchOffer.js");
  ({ LAUNCH_OFFER } = await import("../config/subscriptionPlans.js"));
  const plan = await db.subscriptionPlan.upsert({
    where: { code: "pro" },
    create: { code: "pro", name: "Pro", priceCents: 14900, currency: "RON", interval: "month", isActive: false, meta: { pricing: { monthPriceCents: 14900, yearPriceCents: 149000 } } },
    update: {},
  });
  planId = plan.id;
});

after(async () => {
  if (skip) return;
  await cleanup();
  await db.subscriptionOfferClaim.deleteMany({ where: { offerCode: LAUNCH_OFFER.code } });
  await db.subscriptionOffer.deleteMany({ where: { code: LAUNCH_OFFER.code } });
  await db.$disconnect();
});

beforeEach(async () => {
  if (skip) return;
  await cleanup();
  await db.subscriptionOfferClaim.deleteMany({ where: { offerCode: LAUNCH_OFFER.code } });
  for (let i = 1; i <= 30; i += 1) await db.vendor.create({ data: { id: vendorId(i), displayName: `Atelier test ${i}` } });
});

test("25 de furnizori simultan pentru 20 de locuri: exact 20 rezervări, restul la prețul întreg", { skip }, async () => {
  await setOffer(20);
  const results = await Promise.all(Array.from({ length: 25 }, (_, i) => tryReserve(i + 1)));
  assert.equal(results.filter((r) => r.reserved).length, 20);
  const map = await statuses();
  assert.equal(count(map, "RESERVED"), 20);
  assert.equal(Object.keys(map).length, 20);
  // al 21-lea, venit după: nici rezervare, nici ofertă afișată
  assert.equal((await tryReserve(26)).reserved, false);
  assert.equal(await offer.getOfferForVendor({ db, vendorId: vendorId(26) }), null);
  assert.equal(await offer.getPublicOfferState({ db }), null);
});

test("ultimul loc: 10 cereri simultane, un singur câștigător", { skip }, async () => {
  await setOffer(20);
  // 19 locuri deja confirmate (plăți reale)
  for (let i = 1; i <= 19; i += 1) await offer.markOfferUsed(db, { vendorId: vendorId(i), vendorSubscriptionId: null, stripeSubscriptionId: null });
  assert.deepEqual(await offer.getPublicOfferState({ db }), {
    planCode: "pro",
    period: "month",
    priceCents: 9900,
    months: 12,
    maxClaims: 20,
  });
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => tryReserve(20 + i)));
  assert.equal(results.filter((r) => r.reserved).length, 1);
  const map = await statuses();
  assert.deepEqual([count(map, "USED"), count(map, "RESERVED")], [19, 1]);
  assert.equal(await offer.getPublicOfferState({ db }), null);
});

test("același furnizor, cereri simultane (dublu click): un singur loc, mutat pe ultima încercare", { skip }, async () => {
  await setOffer(20);
  const results = await Promise.all([tryReserve(1), tryReserve(1), tryReserve(1)]);
  assert.ok(results.every((r) => r.reserved));
  const claims = await db.subscriptionOfferClaim.findMany({ where: { vendorId: vendorId(1) } });
  assert.equal(claims.length, 1);
  assert.ok(results.some((r) => r.pendingId === claims[0].vendorSubscriptionId));
  const admin = await offer.getOfferAdmin({ db });
  assert.deepEqual(admin.counts, { used: 0, reserved: 1, free: 19 });
});

test("plată abandonată sau eșuată: locul se eliberează; plata confirmată îl ocupă definitiv", { skip }, async () => {
  await setOffer(2);
  const a = await tryReserve(1);
  const b = await tryReserve(2);
  assert.equal((await tryReserve(3)).reserved, false); // plin cu rezervări

  await offer.releaseOffer(db, a.pendingId); // Stripe: sesiune expirată fără plată
  assert.equal((await tryReserve(3)).reserved, true); // locul eliberat ajunge la altcineva

  await offer.markOfferUsed(db, { vendorId: vendorId(2), vendorSubscriptionId: b.pendingId, stripeSubscriptionId: "sub_test" });
  await offer.releaseOffer(db, b.pendingId); // anularea ulterioară nu eliberează un loc folosit
  assert.equal((await statuses())[vendorId(2)], "USED");
  // furnizorul 2 nu mai primește oferta, nici după anulare
  await setOffer(20);
  assert.equal(await offer.getOfferForVendor({ db, vendorId: vendorId(2) }), null);
  assert.equal((await tryReserve(2)).reserved, false);
});

test("aceeași firmă (CUI) pe alt cont: fără a doua ofertă", { skip }, async () => {
  await setOffer(20);
  await db.vendorBilling.create({ data: { vendorId: vendorId(1), vendorName: "Atelier SRL", address: "Str. Test 1", email: "f@t.test", contactPerson: "Test", phone: "0700000000", cui: "RO 99887766" } });
  await db.vendorBilling.create({ data: { vendorId: vendorId(2), vendorName: "Atelier SRL", address: "Str. Test 1", email: "f@t.test", contactPerson: "Test", phone: "0700000000", cui: "99887766" } });
  await offer.markOfferUsed(db, { vendorId: vendorId(1), vendorSubscriptionId: null, stripeSubscriptionId: null });
  // markOfferUsed nu scrie CUI-ul: îl scrie rezervarea; simulăm o rezervare reală înainte de plată
  await db.subscriptionOfferClaim.update({
    where: { offerCode_vendorId: { offerCode: LAUNCH_OFFER.code, vendorId: vendorId(1) } },
    data: { taxId: "99887766" },
  });
  assert.equal(await offer.getOfferForVendor({ db, vendorId: vendorId(2) }), null);
  assert.equal((await tryReserve(2)).reserved, false);
});

test("Admin micșorează locurile sub cele confirmate: beneficiarii rămân, nimeni nou", { skip }, async () => {
  await setOffer(20);
  for (let i = 1; i <= 5; i += 1) await offer.markOfferUsed(db, { vendorId: vendorId(i), vendorSubscriptionId: null, stripeSubscriptionId: null });
  await offer.saveOfferSettings({ db, enabled: true, maxClaims: 3, endsAt: null, adminId: null });
  const admin = await offer.getOfferAdmin({ db });
  assert.deepEqual([admin.settings.maxClaims, admin.counts], [3, { used: 5, reserved: 0, free: 0 }]);
  assert.equal(count(await statuses(), "USED"), 5);
  assert.equal((await tryReserve(6)).reserved, false);
  // nu se poate urca peste limita din condițiile ofertei
  await offer.saveOfferSettings({ db, enabled: true, maxClaims: 50, endsAt: null, adminId: null });
  assert.equal((await offer.getOfferAdmin({ db })).settings.maxClaims, LAUNCH_OFFER.maxVendors);
});

test("oferta oprită sau expirată: nicio rezervare nouă", { skip }, async () => {
  await setOffer(20, false);
  assert.equal((await tryReserve(1)).reserved, false);
  await db.subscriptionOffer.update({ where: { code: LAUNCH_OFFER.code }, data: { enabled: true, endsAt: new Date(Date.now() - DAY) } });
  assert.equal((await tryReserve(1)).reserved, false);
  assert.equal(await offer.getPublicOfferState({ db }), null);
});
