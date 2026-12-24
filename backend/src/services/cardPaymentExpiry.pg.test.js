// src/services/cardPaymentExpiry.pg.test.js
//
// Expirarea comenzilor CARD neplătite pe PostgreSQL REAL, cu conexiuni separate (ca două instanțe backend):
//  - două expirări simultane -> o singură anulare, stocul refăcut EXACT o dată;
//  - confirmarea plății (webhook) simultan cu expirarea -> câștigă exact una: PAID cu stocul rezervat SAU
//    CANCELLED cu stocul refăcut, niciodată amândouă;
//  - plată în curs în Stripe (3-D Secure) -> amânare, nimic modificat;
//  - comenzile de dinainte de START_AT (istorice) nu sunt atinse.
// Stripe e simulat, fără rețea; emailurile sunt simulate.
//
// OPT-IN: rulează doar cu CARD_EXPIRY_PG_URL spre o bază LOCALĂ de test (host 127.0.0.1 / localhost,
// numele conține „test”), cu schema aplicată. Altfel se sare.
//
//   CARD_EXPIRY_PG_URL=postgresql://postgres@127.0.0.1:55432/expiry_test \
//   npm run test:backend:file -- src/services/cardPaymentExpiry.pg.test.js

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const URL_ = process.env.CARD_EXPIRY_PG_URL || "";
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
  STRIPE_SECRET_KEY: "sk_test_fake",
  MAIL_PROVIDER: "simulate",
});
const skip = safe ? false : "CARD_EXPIRY_PG_URL lipsește sau nu e o bază locală de test";

const START_AT = new Date(Date.now() - 24 * 60 * 60 * 1000);
const CONFIG = { enabled: true, dryRun: false, startAt: START_AT, active: true };
const LATER = () => new Date(Date.now() + 3 * 60 * 60 * 1000); // după termenul de 2 ore

let one, two, expiry, vendorId, productId;
const clients = [];

before(async () => {
  if (skip) return;
  const { PrismaClient } = await import("@prisma/client");
  for (let i = 0; i < 2; i += 1) clients.push(new PrismaClient({ datasources: { db: { url: URL_ } } }));
  [one, two] = clients;
  expiry = await import("./cardPaymentExpiry.js");
  const user = await one.user.create({ data: { email: `expiry-${randomUUID()}@example.com`, passwordHash: "x", firstName: "T", lastName: "T" } });
  vendorId = (await one.vendor.create({ data: { userId: user.id, displayName: "Atelier expirare" } })).id;
  const type = await one.serviceType.create({ data: { code: `t-${randomUUID()}`, name: "Produse" } });
  const service = await one.vendorService.create({ data: { vendorId, typeId: type.id } });
  productId = (await one.product.create({ data: { serviceId: service.id, title: "Produs test", priceCents: 5000, readyQty: 10, availability: "READY" } })).id;
});
after(async () => {
  if (skip) return;
  clients.push((await import("../db.js")).prisma);
  await Promise.all(clients.map((c) => c.$disconnect()));
});

/** Comandă CARD neplătită, cu stocul deja scăzut la plasare (1 bucată). */
async function unpaidOrder({ createdAt = new Date(Date.now() - 3 * 60 * 60 * 1000) } = {}) {
  await one.product.update({ where: { id: productId }, data: { readyQty: { decrement: 1 } } });
  return one.order.create({
    data: {
      orderNumber: `T-${randomUUID()}`, paymentMethod: "CARD", status: "PENDING", createdAt,
      subtotal: 50, shippingTotal: 0, total: 50, shippingAddress: {},
      shipments: { create: { vendorId, status: "PENDING", items: { create: { productId, title: "Produs test", qty: 1, price: 50 } } } },
    },
  });
}

/** Stripe simulat: sesiunile comenzii și intențiile lor. */
function fakeStripe(sessions = [], intents = {}) {
  return {
    checkout: {
      sessions: {
        list: async () => ({ data: sessions.map((s) => ({ ...s })), has_more: false }),
        retrieve: async (id) => sessions.find((s) => s.id === id),
        expire: async (id) => {
          const s = sessions.find((x) => x.id === id);
          if (s.status === "open") s.status = "expired";
          return s;
        },
      },
    },
    paymentIntents: { retrieve: async (id) => intents[id] },
  };
}
const stock = async () => (await one.product.findUnique({ where: { id: productId } })).readyQty;

test("două expirări simultane -> o singură anulare, stocul refăcut exact o dată", { skip }, async () => {
  const order = await unpaidOrder();
  const before = await stock();
  const stripe = fakeStripe([{ id: `cs_${randomUUID()}`, status: "open", payment_status: "unpaid", metadata: { orderId: order.id } }]);
  const results = await Promise.all(
    [one, two].map((prisma) => expiry.expireUnpaidCardOrder({ orderId: order.id, now: LATER(), config: CONFIG, dryRun: false, prisma, stripe }))
  );
  assert.equal(results.filter((r) => r.result === "expired").length, 1, JSON.stringify(results));
  assert.equal(await stock(), before + 1);
  assert.equal((await one.order.findUnique({ where: { id: order.id } })).status, "CANCELLED");
});

test("confirmarea plății simultan cu expirarea -> exact unul câștigă (repetat)", { skip }, async () => {
  for (let i = 0; i < 8; i += 1) {
    const order = await unpaidOrder();
    const before = await stock();
    const stripe = fakeStripe([]);
    // webhook-ul marchează plata CONDIȚIONAT (aceeași regulă ca handleOrderPaymentIntentSucceeded)
    const markPaid = () =>
      two.order.updateMany({ where: { id: order.id, status: "PENDING", paidAt: null }, data: { status: "PAID", paidAt: new Date(), stripeChargeId: `ch_${randomUUID()}` } });
    const [exp, paid] = await Promise.all([
      expiry.expireUnpaidCardOrder({ orderId: order.id, now: LATER(), config: CONFIG, dryRun: false, prisma: one, stripe }),
      markPaid(),
    ]);
    const final = await one.order.findUnique({ where: { id: order.id }, include: { shipments: true } });
    if (final.status === "PAID") {
      assert.equal(paid.count, 1);
      assert.notEqual(exp.result, "expired", JSON.stringify(exp));
      assert.equal(await stock(), before, "plătită: stocul rămâne rezervat");
      assert.equal(final.shipments[0].status, "PENDING");
    } else {
      assert.equal(final.status, "CANCELLED");
      assert.equal(exp.result, "expired");
      assert.equal(paid.count, 0, "webhook-ul nu mai poate marca plătită o comandă anulată (urmează rambursarea automată)");
      assert.equal(await stock(), before + 1);
    }
  }
});

test("plată în curs în Stripe (3-D Secure neterminat) -> amânare, nimic modificat", { skip }, async () => {
  const order = await unpaidOrder();
  const before = await stock();
  const stripe = fakeStripe(
    [{ id: `cs_${randomUUID()}`, status: "open", payment_status: "unpaid", payment_intent: "pi_x", metadata: { orderId: order.id } }],
    { pi_x: { id: "pi_x", status: "requires_action" } }
  );
  const res = await expiry.expireUnpaidCardOrder({ orderId: order.id, now: LATER(), config: CONFIG, dryRun: false, prisma: one, stripe });
  assert.equal(res.result, "deferred");
  assert.equal((await one.order.findUnique({ where: { id: order.id } })).status, "PENDING");
  assert.equal(await stock(), before);
});

test("comenzile de dinainte de START_AT (istorice) și DRY_RUN nu sunt atinse", { skip }, async () => {
  const old = await unpaidOrder({ createdAt: new Date(START_AT.getTime() - 60 * 60 * 1000) });
  const fresh = await unpaidOrder();
  const before = await stock();
  const stripe = fakeStripe([]);
  const a = await expiry.expireUnpaidCardOrder({ orderId: old.id, now: LATER(), config: CONFIG, dryRun: false, prisma: one, stripe });
  assert.deepEqual([a.result, a.reason], ["skipped", "before_start_at"]);
  const b = await expiry.expireUnpaidCardOrder({ orderId: fresh.id, now: LATER(), config: { ...CONFIG, dryRun: true, active: false }, dryRun: true, prisma: one, stripe });
  assert.equal(b.result, "would_expire");
  assert.deepEqual(
    (await one.order.findMany({ where: { id: { in: [old.id, fresh.id] } } })).map((o) => o.status),
    ["PENDING", "PENDING"]
  );
  assert.equal(await stock(), before);
});
