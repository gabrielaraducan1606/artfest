// src/services/orderFinance.pg.test.js
//
// Blocarea per comandă pe PostgreSQL REAL, cu conexiuni separate (ca două instanțe backend): transfer vs.
// rambursare, rambursări simultane, transfer vs. anulare. Stripe e simulat, fără rețea.
//
// OPT-IN: rulează doar cu ORDER_FINANCE_PG_URL spre o bază LOCALĂ de test (host 127.0.0.1 / localhost,
// numele conține „test”), cu toate migrațiile aplicate. Altfel se sare.
//
//   ORDER_FINANCE_PG_URL=postgresql://postgres@127.0.0.1:55439/finance_test \
//   npm run test:backend:file -- src/services/orderFinance.pg.test.js

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createStripeMoney } from "../testkit/fakeStripeMoney.js";

const URL_ = process.env.ORDER_FINANCE_PG_URL || "";
const safe = (() => {
  try {
    const u = new URL(URL_);
    return ["127.0.0.1", "localhost"].includes(u.hostname) && /test/i.test(u.pathname);
  } catch {
    return false;
  }
})();
// clientul implicit (db.js: notificări) folosește aceeași bază locală, niciodată cea din .env
Object.assign(process.env, {
  DATABASE_URL: safe ? URL_ : "postgresql://test:test@127.0.0.1:5/x",
  DIRECT_URL: safe ? URL_ : "postgresql://test:test@127.0.0.1:5/x",
  STRIPE_SECRET_KEY: "sk_test_fake",
});
const skip = safe ? false : "ORDER_FINANCE_PG_URL lipsește sau nu e o bază locală de test";

let one, two, finance, vendorId;
const clients = [];

before(async () => {
  if (skip) return;
  const { PrismaClient } = await import("@prisma/client");
  for (let i = 0; i < 2; i += 1) clients.push(new PrismaClient({ datasources: { db: { url: URL_ } } }));
  [one, two] = clients;
  finance = await import("./orderFinance.js");
  const user = await one.user.create({ data: { email: `finance-${randomUUID()}@example.com`, passwordHash: "x", firstName: "T", lastName: "T" } });
  vendorId = (await one.vendor.create({ data: { userId: user.id, displayName: "Atelier test", stripeAccountId: `acct_${randomUUID()}` } })).id;
});
after(async () => {
  if (skip) return;
  clients.push((await import("../db.js")).prisma);
  await Promise.all(clients.map((c) => c.$disconnect()));
});

async function setup() {
  const order = await one.order.create({
    data: {
      orderNumber: `T-${randomUUID()}`, paymentMethod: "CARD", status: "PAID", paidAt: new Date(), stripeChargeId: `ch_${randomUUID()}`,
      subtotal: 120, shippingTotal: 30, total: 150, shippingAddress: {}, shipments: { create: { vendorId } },
    },
  });
  const money = createStripeMoney({ orderId: order.id, chargeId: order.stripeChargeId, amount: 15000 });
  const refund = (prisma) =>
    finance.executeFullRefund({ prisma, stripe: money.stripe, orderId: order.id, chargeId: order.stripeChargeId, currency: "RON", source: "ADMIN" });
  const transfer = (prisma) =>
    finance.createOrderTransfer({
      prisma, stripe: money.stripe, order, vendorId, chargeId: order.stripeChargeId, idempotencyKey: `order-transfer-${order.id}`,
      params: {
        amount: 14500, currency: "ron", destination: "acct_a", source_transaction: order.stripeChargeId,
        transfer_group: `order_${order.id}`, metadata: { orderId: order.id, vendorId },
      },
    });
  return { order, money, refund, transfer };
}

test("transfer și rambursare în același timp, din două instanțe: vânzătorul nu rămâne niciodată cu banii", { skip }, async () => {
  const seen = { transferFirst: 0, refundFirst: 0 };
  for (let i = 0; i < 25; i += 1) {
    const { money, refund, transfer } = await setup();
    // întârzieri diferite, ca să apară ambele ordini
    const late = () => new Promise((resolve) => setTimeout(resolve, i % 5 * 8)).then(() => transfer(one));
    const run = i % 2 ? [transfer(one), refund(two)] : [refund(two), late()];
    const settled = await Promise.allSettled(run);
    const [transferred, refunded] = i % 2 ? settled : settled.reverse();
    assert.equal(refunded.status, "fulfilled", refunded.reason?.message);

    if (transferred.status === "rejected") {
      assert.equal(transferred.reason.code, "refund_exists");
      assert.deepEqual([money.calls.transfers, refunded.value.ok, money.refunded()], [0, true, 15000]);
      seen.refundFirst += 1;
    } else {
      // rambursarea a așteptat sau a fost refuzată; la reluare recuperează transferul
      if (!refunded.value.ok) {
        assert.equal(refunded.value.error, "transfer_in_progress");
        assert.equal(money.refunded(), 0);
        assert.equal((await refund(two)).ok, true);
      }
      assert.deepEqual([money.transfers[0].amount_reversed, money.refunded()], [14500, 15000]);
      seen.transferFirst += 1;
    }
  }
  assert.ok(seen.transferFirst && seen.refundFirst, JSON.stringify(seen));
});

test("rambursări simultane din două instanțe: o singură operațiune, o singură plată", { skip }, async () => {
  for (let i = 0; i < 10; i += 1) {
    const { order, money, refund } = await setup();
    const results = await Promise.all([refund(one), refund(two), refund(one), refund(two)]);
    assert.ok(results.some((r) => r.ok));
    assert.ok(results.filter((r) => !r.ok).every((r) => r.error === "refund_in_progress"));
    assert.deepEqual([money.calls.refunds, money.refunded()], [1, 15000]);
    assert.equal(await one.orderRefund.count({ where: { orderId: order.id } }), 1);
  }
});

test("baza de date refuză a doua rambursare activă, chiar fără blocarea aplicației; după eșec e permisă una nouă", { skip }, async () => {
  const { order } = await setup();
  const create = () =>
    one.orderRefund.create({ data: { orderId: order.id, stripeChargeId: "ch", idempotencyKey: randomUUID(), scope: "FULL", source: "ADMIN", amountCents: 1, currency: "RON" } });
  const first = await create();
  await assert.rejects(create(), { code: "P2002" });
  await one.orderRefund.update({ where: { id: first.id }, data: { status: "FAILED" } });
  await create();
});

test("anularea blochează comanda: transferul așteaptă și apoi e refuzat", { skip }, async () => {
  const { order, money, transfer } = await setup();
  let started;
  const locked = new Promise((resolve) => { started = resolve; });
  let pending;
  await two.$transaction(async (tx) => {
    await finance.lockOrder(tx, order.id);
    pending = transfer(one).then(() => "transferred", (e) => e.code);
    started();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(await tx.orderTransfer.count({ where: { orderId: order.id } }), 0, "transferul așteaptă blocarea");
    await tx.order.update({ where: { id: order.id }, data: { status: "CANCELLED" } });
  });
  await locked;
  assert.equal(await pending, "order_cancelled");
  assert.equal(money.calls.transfers, 0);
});

test("interogările reale: rambursare din Dashboard sincronizată, situația plății și plățile neprelucrate", { skip }, async () => {
  const { syncOrderRefunds } = await import("./orderRefundSync.js");
  const { listOrderFinanceIssues, loadOrderFinance } = await import("./orderFinanceView.js");
  const { order, money } = await setup();
  const issueOf = async () => (await listOrderFinanceIssues({ prisma: one })).issues.find((i) => i.orderId === order.id);

  assert.equal((await issueOf()).kind, "TRANSFER_MISSING");
  const before = await loadOrderFinance({ prisma: one, stripe: money.stripe, orderId: order.id });
  assert.deepEqual([before.paidCents, before.transferredCents, before.remainingCents, before.canRefund], [15000, 0, 15000, true]);

  money.dashboardRefund(15000);
  // același eveniment livrat simultan la două instanțe
  await Promise.allSettled([one, two].map((prisma) => syncOrderRefunds({ prisma, stripe: money.stripe, chargeId: money.charge.id })));
  await syncOrderRefunds({ prisma: one, stripe: money.stripe, chargeId: money.charge.id });

  const operations = await one.orderRefund.findMany({ where: { orderId: order.id } });
  assert.deepEqual(operations.map((o) => [o.source, o.status]), [["STRIPE_DASHBOARD", "SUCCEEDED"]]);
  const fresh = await one.order.findUnique({ where: { id: order.id }, include: { shipments: true } });
  assert.deepEqual([fresh.status, fresh.shipments[0].status, money.refunds.length], ["CANCELLED", "REFUSED", 1]);
  const notices = await one.notification.findMany({ where: { vendorId, dedupeKey: { contains: order.id } } });
  assert.equal(notices.length, 1);
  assert.equal(await issueOf(), undefined);
  const after = await loadOrderFinance({ prisma: one, stripe: money.stripe, orderId: order.id });
  assert.deepEqual([after.refundedCents, after.remainingCents, after.finished], [15000, 0, true]);
});
