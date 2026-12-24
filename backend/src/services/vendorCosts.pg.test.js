// src/services/vendorCosts.pg.test.js
//
// Evidența costurilor nerecuperabile (services/vendorCosts.js) pe PostgreSQL REAL, cu fluxurile reale de
// rambursare și transfer (orderFinance.js). Stripe e simulat, fără rețea, fără emailuri.
//
// OPT-IN: rulează doar cu VENDOR_COSTS_PG_URL spre o bază LOCALĂ de test (host 127.0.0.1 / localhost, numele
// conține „test”), cu schema curentă aplicată (inclusiv 20261221120000_vendor_cost_ledger). Altfel se sare.
//
//   VENDOR_COSTS_PG_URL=postgresql://postgres@127.0.0.1:55432/costs_test \
//   npm run test:backend:file -- src/services/vendorCosts.pg.test.js

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createStripeMoney } from "../testkit/fakeStripeMoney.js";

const URL_ = process.env.VENDOR_COSTS_PG_URL || "";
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
  VENDOR_COST_TRACKING_ENABLED: "true",
  VENDOR_COST_RECOVERY_ENABLED: "true", // fără regulă aprobată în cod tot oprit: verificat mai jos
  REFUND_COVER_VENDOR_SHORTFALL: "",
});
const skip = safe ? false : "VENDOR_COSTS_PG_URL lipsește sau nu e o bază locală de test";

let db, db2, finance, costs;
const ON = { enabled: true, ruleVersion: "2027-03-costs-draft", ruleApproved: true }; // regula „aprobată” doar în test

before(async () => {
  if (skip) return;
  const { PrismaClient } = await import("@prisma/client");
  db = new PrismaClient({ datasources: { db: { url: URL_ } } });
  db2 = new PrismaClient({ datasources: { db: { url: URL_ } } });
  finance = await import("./orderFinance.js");
  costs = await import("./vendorCosts.js");
});
after(async () => {
  if (skip) return;
  await Promise.all([db.$disconnect(), db2.$disconnect(), (await import("../db.js")).prisma.$disconnect()]);
});

async function newVendor(name = "Atelier") {
  const user = await db.user.create({ data: { email: `costs-${randomUUID()}@example.com`, passwordHash: "x", firstName: "T", lastName: "T" } });
  const acct = `acct_${randomUUID().slice(0, 12)}`;
  const vendor = await db.vendor.create({ data: { userId: user.id, displayName: `${name} ${acct}`, stripeAccountId: acct } });
  return { id: vendor.id, acct };
}

/** Comandă CARD plătită: o livrare + un rând SALE per vânzător, cu taxa Stripe alocată (ca cardSaleLedger). */
async function paidOrder({ vendors, salesChannel = "OWN_STORE", withFee = true }) {
  const total = vendors.reduce((t, v) => t + v.gross, 0);
  const order = await db.order.create({
    data: {
      orderNumber: `T-${randomUUID()}`, paymentMethod: "CARD", status: "PAID", paidAt: new Date(), stripeChargeId: `ch_${randomUUID()}`,
      subtotal: total, shippingTotal: 0, total, shippingAddress: {}, salesChannel,
      shipments: { create: vendors.map((v) => ({ vendorId: v.id })) },
    },
  });
  for (const v of vendors) {
    await db.vendorEarningEntry.create({
      data: {
        vendorId: v.id, orderId: order.id, type: "SALE", itemsNet: v.gross, commissionNet: v.commission || 0, vendorNet: v.gross - (v.commission || 0),
        meta: withFee ? { gross: v.gross, stripeFeeAllocated: v.fee, commissionBps: v.commission ? 500 : 0, planCode: "basic" } : { gross: v.gross },
      },
    });
  }
  const money = createStripeMoney({ orderId: order.id, chargeId: order.stripeChargeId, amount: Math.round(total * 100) });
  return { order, money };
}

const transferOf = (prisma, { order, money }, v, options = {}) =>
  finance.createOrderTransfer({
    prisma, stripe: money.stripe, order, vendorId: v.id, chargeId: order.stripeChargeId, idempotencyKey: `order-transfer-${order.id}-${v.id}`,
    params: {
      amount: Math.round((v.gross - (v.commission || 0) - v.fee) * 100), currency: "ron", destination: v.acct, source_transaction: order.stripeChargeId,
      transfer_group: `order_${order.id}`, metadata: { orderId: order.id, vendorId: v.id },
    },
    ...options,
  });

const fullRefund = (prisma, { order, money }) =>
  finance.executeFullRefund({ prisma, stripe: money.stripe, orderId: order.id, chargeId: order.stripeChargeId, currency: "RON", source: "ADMIN" });

const chargesOf = (orderId) => db.vendorCostCharge.findMany({ where: { orderId }, include: { events: true, recoveries: true }, orderBy: { vendorId: "asc" } });

test("rambursare integrală: taxa reală per vânzător, o singură dată, responsabil nedeterminat, nimic reținut", { skip }, async () => {
  const a = { ...(await newVendor("A")), gross: 89, fee: 2.34 };
  const b = { ...(await newVendor("B")), gross: 61, fee: 1.6, commission: 3.05 };
  const ctx = await paidOrder({ vendors: [a, b] });
  await transferOf(db, ctx, a);
  await transferOf(db, ctx, b);
  const ledgerBefore = await db.vendorEarningEntry.findMany({ where: { orderId: ctx.order.id }, orderBy: { id: "asc" } });

  const result = await fullRefund(db, ctx);
  assert.equal(result.ok, true);
  // clientul primește TOT, independent de costuri
  assert.equal(ctx.money.refunded(), 15000);

  const rows = await chargesOf(ctx.order.id);
  const byVendor = Object.fromEntries(rows.map((r) => [r.vendorId, r]));
  assert.equal(rows.length, 2);
  assert.equal(byVendor[a.id].amountCents, 234);
  assert.equal(byVendor[b.id].amountCents, 160);
  for (const r of rows) {
    assert.equal(r.kind, "STRIPE_FEE_LOST");
    assert.equal(r.refundScope, "FULL");
    assert.equal(r.salesChannel, "OWN_STORE");
    assert.equal(r.responsibleParty, "UNDETERMINED");
    assert.equal(r.costBearer, null);
    assert.equal(r.status, "RECORDED");
    assert.equal(r.recoveredCents, 0);
    assert.equal(r.ruleVersion, "2027-03-costs-draft");
    assert.deepEqual(r.events.map((e) => e.type), ["CREATED"]);
  }

  // reluări (webhook repetat, reluarea rambursării): nicio dublare
  const op = await db.orderRefund.findFirst({ where: { orderId: ctx.order.id, status: "SUCCEEDED" } });
  const again = await costs.recordRefundFeeCosts({ prisma: db, orderRefundId: op.id });
  assert.equal(again.recorded.length, 0);
  await fullRefund(db, ctx);
  assert.equal((await chargesOf(ctx.order.id)).length, 2);

  // datele financiare istorice (ledger SALE / comision 2027-03-final) neatinse; nicio ADJUSTMENT
  const ledgerAfter = await db.vendorEarningEntry.findMany({ where: { orderId: ctx.order.id, type: "SALE" }, orderBy: { id: "asc" } });
  assert.deepEqual(ledgerAfter.map((e) => [e.id, String(e.itemsNet), String(e.commissionNet), String(e.vendorNet)]), ledgerBefore.map((e) => [e.id, String(e.itemsNet), String(e.commissionNet), String(e.vendorNet)]));
  assert.equal(await db.vendorEarningEntry.count({ where: { orderId: ctx.order.id, type: "ADJUSTMENT" } }), 0);
});

test("rambursări parțiale: cost proporțional, cumulat plafonat la taxa reală", { skip }, async () => {
  const v = { ...(await newVendor("P")), gross: 100, fee: 3 };
  const ctx = await paidOrder({ vendors: [v] });
  const tr = await transferOf(db, ctx, v);
  const partial = async (n, amountCents) => {
    const charge = await ctx.money.stripe.charges.retrieve(ctx.order.stripeChargeId);
    return finance.executeReturnRefund({
      prisma: db, stripe: ctx.money.stripe, orderId: ctx.order.id, charge, currency: "RON", actorId: "admin", returnRequestId: `rr-${ctx.order.id}-${n}`,
      transferId: tr.id, vendorId: v.id, amountCents, reversalCents: Math.round((tr.amount * amountCents) / 10000), metadata: {},
    });
  };
  assert.equal((await partial(1, 4000)).ok, true); // 40% -> 1.20
  assert.equal((await partial(2, 5000)).ok, true); // 50% -> 1.50
  assert.equal((await partial(3, 1000)).ok, true); // 10% -> 0.30 (total = 3.00, exact taxa)
  assert.equal(ctx.money.refunded(), 10000);
  const rows = await chargesOf(ctx.order.id);
  assert.deepEqual(rows.map((r) => r.amountCents).sort((x, y) => x - y), [30, 120, 150]);
  assert.ok(rows.every((r) => r.refundScope === "PARTIAL"));
  // o rambursare integrală ulterioară nu mai poate adăuga nimic peste taxa reală
  const total = rows.reduce((t, r) => t + r.amountCents, 0);
  assert.equal(total, 300);
  assert.equal(costs.refundFeeCost({ feeCents: 300, grossCents: 10000, scope: "FULL", refundedCents: 10000, alreadyRecordedCents: total }), 0);
});

test("comenzi istorice fără taxa alocată și evidența oprită: nimic înregistrat, rambursarea neschimbată", { skip }, async () => {
  const v = { ...(await newVendor("H")), gross: 50, fee: 1.2 };
  const old = await paidOrder({ vendors: [v], salesChannel: null, withFee: false });
  await transferOf(db, old, v);
  assert.equal((await fullRefund(db, old)).ok, true);
  assert.equal(old.money.refunded(), 5000);
  assert.equal((await chargesOf(old.order.id)).length, 0);

  const ctx = await paidOrder({ vendors: [v] });
  await transferOf(db, ctx, v);
  process.env.VENDOR_COST_TRACKING_ENABLED = "";
  try {
    assert.equal((await fullRefund(db, ctx)).ok, true);
  } finally {
    process.env.VENDOR_COST_TRACKING_ENABLED = "true";
  }
  assert.equal(ctx.money.refunded(), 5000);
  assert.equal((await chargesOf(ctx.order.id)).length, 0);
});

test("recuperarea e oprită fără regulă aprobată, chiar cu flagul activ: transferul pleacă întreg", { skip }, async () => {
  assert.equal(costs.costRecoveryConfig().enabled, false);
  const v = { ...(await newVendor("Off")), gross: 100, fee: 3 };
  const first = await paidOrder({ vendors: [v] });
  await transferOf(db, first, v);
  await fullRefund(db, first);
  const [charge] = await chargesOf(first.order.id);
  await db.vendorCostCharge.update({ where: { id: charge.id }, data: { responsibleParty: "CUSTOMER", costBearer: "VENDOR", status: "RECOVERABLE" } });

  const next = await paidOrder({ vendors: [v] });
  const tr = await transferOf(db, next, v); // configurația implicită
  assert.equal(tr.amount, 9700);
  assert.equal((await db.vendorCostRecovery.count({ where: { chargeId: charge.id } })), 0);
});

test("recuperare parțială apoi integrală din transferuri, fără depășirea costului și fără dublare", { skip }, async () => {
  const v = { ...(await newVendor("R")), gross: 100, fee: 3 };
  // datorie de 5.00 lei (simulează o regulă aprobată + responsabil stabilit)
  const debtOrder = await paidOrder({ vendors: [v] });
  const op = await db.orderRefund.create({
    data: { orderId: debtOrder.order.id, stripeChargeId: debtOrder.order.stripeChargeId, idempotencyKey: `k-${randomUUID()}`, scope: "FULL", source: "ADMIN", status: "SUCCEEDED", amountCents: 10000, currency: "RON" },
  });
  const debt = await db.vendorCostCharge.create({
    data: {
      vendorId: v.id, orderId: debtOrder.order.id, orderRefundId: op.id, kind: "STRIPE_FEE_LOST", responsibleParty: "CUSTOMER", costBearer: "VENDOR",
      amountCents: 500, status: "RECOVERABLE", ruleVersion: "2027-03-costs-draft", idempotencyKey: `test-debt-${randomUUID()}`,
    },
  });

  // transfer mic (1.50 lei): recuperează cel mult transferul - 1 ban
  const small = { ...v, gross: 4.5, fee: 0 };
  const o1 = await paidOrder({ vendors: [small] });
  const t1 = await transferOf(db, o1, small, { costRecovery: ON });
  assert.equal(t1.amount, 1);
  let row = await db.vendorCostCharge.findUnique({ where: { id: debt.id } });
  assert.equal(row.recoveredCents, 449);
  assert.equal(row.status, "PARTIALLY_RECOVERED");
  // metadata transferului arată compensarea
  assert.equal(o1.money.transfers.at(-1).metadata.costRecoveredCents, "449");

  // același transfer cerut din nou (webhook repetat): același rezultat, nicio recuperare nouă
  await transferOf(db, o1, small, { costRecovery: ON });
  assert.equal(o1.money.calls.transfers, 1);
  assert.equal(await db.vendorCostRecovery.count({ where: { chargeId: debt.id } }), 1);

  // al doilea transfer: doar restul (0.51), apoi RECOVERED
  const o2 = await paidOrder({ vendors: [v] });
  const t2 = await transferOf(db, o2, v, { costRecovery: ON });
  assert.equal(t2.amount, 9700 - 51);
  row = await db.vendorCostCharge.findUnique({ where: { id: debt.id }, include: { events: true } });
  assert.equal(row.recoveredCents, 500);
  assert.equal(row.status, "RECOVERED");
  assert.deepEqual(row.events.map((e) => e.type).sort(), ["RECOVERED", "RECOVERED"]);

  // al treilea transfer: nimic de recuperat
  const o3 = await paidOrder({ vendors: [v] });
  assert.equal((await transferOf(db, o3, v, { costRecovery: ON })).amount, 9700);

  // baza refuză o recuperare peste cost
  await assert.rejects(db.vendorCostCharge.update({ where: { id: debt.id }, data: { recoveredCents: 501 } }), /check|constraint|violat/i);
});

test("două transferuri simultane (instanțe diferite) nu recuperează împreună mai mult decât costul", { skip }, async () => {
  for (let i = 0; i < 6; i += 1) {
    const v = { ...(await newVendor("C")), gross: 100, fee: 3 };
    const base = await paidOrder({ vendors: [v] });
    const op = await db.orderRefund.create({
      data: { orderId: base.order.id, stripeChargeId: base.order.stripeChargeId, idempotencyKey: `k-${randomUUID()}`, scope: "FULL", source: "ADMIN", status: "SUCCEEDED", amountCents: 10000, currency: "RON" },
    });
    const debt = await db.vendorCostCharge.create({
      data: {
        vendorId: v.id, orderId: base.order.id, orderRefundId: op.id, kind: "STRIPE_FEE_LOST", responsibleParty: "CUSTOMER", costBearer: "VENDOR",
        amountCents: 700, status: "RECOVERABLE", ruleVersion: "2027-03-costs-draft", idempotencyKey: `test-race-${randomUUID()}`,
      },
    });
    const [x, y] = [await paidOrder({ vendors: [v] }), await paidOrder({ vendors: [v] })];
    const [r1, r2] = await Promise.all([transferOf(db, x, v, { costRecovery: ON }), transferOf(db2, y, v, { costRecovery: ON })]);
    const row = await db.vendorCostCharge.findUnique({ where: { id: debt.id } });
    assert.equal(row.recoveredCents, 700);
    assert.equal(9700 * 2 - r1.amount - r2.amount, 700);
  }
});

test("transferul compensat e reversat la rambursare: compensarea se anulează, datoria redevine deschisă", { skip }, async () => {
  const v = { ...(await newVendor("Rev")), gross: 100, fee: 3 };
  const base = await paidOrder({ vendors: [v] });
  const op = await db.orderRefund.create({
    data: { orderId: base.order.id, stripeChargeId: base.order.stripeChargeId, idempotencyKey: `k-${randomUUID()}`, scope: "FULL", source: "ADMIN", status: "SUCCEEDED", amountCents: 10000, currency: "RON" },
  });
  const debt = await db.vendorCostCharge.create({
    data: {
      vendorId: v.id, orderId: base.order.id, orderRefundId: op.id, kind: "STRIPE_FEE_LOST", responsibleParty: "CUSTOMER", costBearer: "VENDOR",
      amountCents: 300, status: "RECOVERABLE", ruleVersion: "2027-03-costs-draft", idempotencyKey: `test-rev-${randomUUID()}`,
    },
  });
  const ctx = await paidOrder({ vendors: [v] });
  const tr = await transferOf(db, ctx, v, { costRecovery: ON });
  assert.equal(tr.amount, 9400);
  assert.equal((await fullRefund(db, ctx)).ok, true);
  assert.equal(ctx.money.refunded(), 10000); // clientul: tot

  const row = await db.vendorCostCharge.findUnique({ where: { id: debt.id }, include: { recoveries: true } });
  assert.equal(row.recoveredCents, 0);
  assert.equal(row.status, "RECOVERABLE");
  assert.deepEqual(row.recoveries.map((r) => r.amountCents).sort((p, q) => p - q), [-300, 300]);
  // reluarea rambursării nu anulează a doua oară
  await fullRefund(db, ctx);
  assert.equal((await db.vendorCostRecovery.count({ where: { chargeId: debt.id } })), 2);
});

test("transfer refuzat definitiv, apoi rambursare: compensarea înregistrată pe el se anulează", { skip }, async () => {
  const v = { ...(await newVendor("Fail")), gross: 100, fee: 3 };
  const base = await paidOrder({ vendors: [v] });
  const op = await db.orderRefund.create({
    data: { orderId: base.order.id, stripeChargeId: base.order.stripeChargeId, idempotencyKey: `k-${randomUUID()}`, scope: "FULL", source: "ADMIN", status: "SUCCEEDED", amountCents: 10000, currency: "RON" },
  });
  const debt = await db.vendorCostCharge.create({
    data: {
      vendorId: v.id, orderId: base.order.id, orderRefundId: op.id, kind: "STRIPE_FEE_LOST", responsibleParty: "CUSTOMER", costBearer: "VENDOR",
      amountCents: 200, status: "RECOVERABLE", ruleVersion: "2027-03-costs-draft", idempotencyKey: `test-fail-${randomUUID()}`,
    },
  });
  const ctx = await paidOrder({ vendors: [v] });
  ctx.money.fail.transfer = "refused";
  await assert.rejects(transferOf(db, ctx, v, { costRecovery: ON }));
  assert.equal((await db.vendorCostCharge.findUnique({ where: { id: debt.id } })).recoveredCents, 200);

  assert.equal((await fullRefund(db, ctx)).ok, true);
  const row = await db.vendorCostCharge.findUnique({ where: { id: debt.id } });
  assert.equal(row.recoveredCents, 0);
  assert.equal(row.status, "RECOVERABLE");
});

test("sold insuficient: implicit rambursarea se oprește ca înainte; cu acoperirea activă clientul e rambursat integral", { skip }, async () => {
  const v = { ...(await newVendor("Low")), gross: 100, fee: 3 };
  const ctx = await paidOrder({ vendors: [v] });
  await transferOf(db, ctx, v);
  ctx.money.balances[v.acct] = 1000; // 10 lei, transferul e 97

  const blocked = await fullRefund(db, ctx);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, "vendor_insufficient_funds");
  assert.equal(ctx.money.refunded(), 0);
  assert.equal((await chargesOf(ctx.order.id)).length, 0);

  process.env.REFUND_COVER_VENDOR_SHORTFALL = "true";
  try {
    const covered = await fullRefund(db, ctx);
    assert.equal(covered.ok, true);
    assert.equal(ctx.money.refunded(), 10000); // clientul: suma integrală, fără condiționare
  } finally {
    process.env.REFUND_COVER_VENDOR_SHORTFALL = "";
  }
  let rows = await chargesOf(ctx.order.id);
  const shortfall = rows.find((r) => r.kind === "TRANSFER_NOT_RECOVERED");
  const fee = rows.find((r) => r.kind === "STRIPE_FEE_LOST");
  assert.equal(shortfall.amountCents, 9700);
  assert.equal(shortfall.responsibleParty, "VENDOR");
  assert.equal(shortfall.status, "RECORDED"); // regula neaprobată: doar evidență
  assert.equal(fee.amountCents, 300);

  // vânzătorul are din nou sold: reluarea recuperează transferul, datoria se stinge, fără dublare
  ctx.money.balances[v.acct] = undefined;
  assert.equal((await fullRefund(db, ctx)).ok, true);
  rows = await chargesOf(ctx.order.id);
  const settled = rows.find((r) => r.kind === "TRANSFER_NOT_RECOVERED");
  assert.equal(settled.recoveredCents, 9700);
  assert.equal(settled.status, "RECOVERED"); // recuperată prin reversarea Stripe, nu prin deducere
  assert.equal(rows.length, 2);
  assert.equal(ctx.money.refunded(), 10000);
});

test("Admin / vânzător: responsabil, renunțare, contestare, cu istoric complet", { skip }, async () => {
  const v = { ...(await newVendor("Adm")), gross: 100, fee: 3 };
  const ctx = await paidOrder({ vendors: [v] });
  await transferOf(db, ctx, v);
  await fullRefund(db, ctx);
  const [charge] = await chargesOf(ctx.order.id);

  let row = await costs.setCostResponsibility({ prisma: db, chargeId: charge.id, responsibleParty: "ARTFEST", reasonCode: "platform_error", actorUserId: "admin-1" });
  assert.equal(row.status, "ARTFEST_BORNE");
  assert.equal(row.costBearer, "ARTFEST");
  row = await costs.setCostResponsibility({ prisma: db, chargeId: charge.id, responsibleParty: "CUSTOMER", actorUserId: "admin-1" });
  assert.equal(row.costBearer, "VENDOR");
  assert.equal(row.status, "RECORDED"); // regula neaprobată: nimic datorat
  await assert.rejects(costs.changeCostStatus({ prisma: db, chargeId: charge.id, action: "dispute", vendorId: "alt-vendor" }), /not_found/);
  row = await costs.changeCostStatus({ prisma: db, chargeId: charge.id, action: "dispute", note: "clientul a anulat din greșeala platformei", vendorId: v.id });
  assert.equal(row.status, "DISPUTED");
  row = await costs.changeCostStatus({ prisma: db, chargeId: charge.id, action: "waive", note: "acceptat", actorUserId: "admin-1" });
  assert.equal(row.status, "WAIVED");

  const events = await db.vendorCostEvent.findMany({ where: { chargeId: charge.id }, orderBy: { createdAt: "asc" } });
  assert.deepEqual(events.map((e) => e.type), ["CREATED", "RESPONSIBILITY_SET", "RESPONSIBILITY_SET", "DISPUTED", "WAIVED"]);

  const list = await costs.listVendorCosts({ prisma: db, vendorId: v.id });
  assert.equal(list.charges.length, 1);
  assert.equal(list.summary.owedCents, 0);
});
