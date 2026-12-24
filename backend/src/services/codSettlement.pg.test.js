// src/services/codSettlement.pg.test.js
//
// Rambursuri Sameday + decontări (services/codSettlement.js) pe PostgreSQL REAL. Fără rețea, fără Sameday.
//
// OPT-IN: rulează doar cu COD_SETTLEMENT_PG_URL spre o bază LOCALĂ de test (127.0.0.1 / localhost, numele conține
// „test”), cu schema curentă aplicată (inclusiv 20261221140000_cod_settlement_ledger). Altfel se sare.
//
//   COD_SETTLEMENT_PG_URL=postgresql://postgres@127.0.0.1:55433/cod_test \
//   npm run test:backend:file -- src/services/codSettlement.pg.test.js

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const URL_ = process.env.COD_SETTLEMENT_PG_URL || "";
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
  COD_SETTLEMENT_ENABLED: "",
  VENDOR_COST_TRACKING_ENABLED: "true",
});
const skip = safe ? false : "COD_SETTLEMENT_PG_URL lipsește sau nu e o bază locală de test";

let db, db2, cod, costs;
const START = new Date("2026-01-01T00:00:00Z");
const ON = { enabled: true, startAt: START, ruleVersion: "cod-2027-draft" }; // pornit DOAR în test

before(async () => {
  if (skip) return;
  const { PrismaClient } = await import("@prisma/client");
  db = new PrismaClient({ datasources: { db: { url: URL_ } } });
  db2 = new PrismaClient({ datasources: { db: { url: URL_ } } });
  cod = await import("./codSettlement.js");
  costs = await import("./vendorCosts.js");
});
after(async () => {
  if (skip) return;
  await Promise.all([db.$disconnect(), db2.$disconnect(), (await import("../db.js")).prisma.$disconnect()]);
});

async function newVendor() {
  const user = await db.user.create({ data: { email: `cod-${randomUUID()}@example.com`, passwordHash: "x", firstName: "T", lastName: "T" } });
  return db.vendor.create({ data: { userId: user.id, displayName: `Atelier ${randomUUID().slice(0, 8)}` } });
}

/** Comandă cu AWB pe contul Artfest: 2 x 50 lei produse + 20 lei transport. */
async function shipmentWithAwb({ vendorId, paymentMethod = "COD", codAmount = 120, fulfillment = null, awbReported = 17.5, salesChannel = "MARKETPLACE" }) {
  const order = await db.order.create({
    data: { orderNumber: `T-${randomUUID()}`, paymentMethod, status: "PENDING", subtotal: 100, shippingTotal: 20, total: 120, shippingAddress: {}, salesChannel },
  });
  const shipment = await db.shipment.create({
    data: {
      orderId: order.id, vendorId, price: 20, status: "AWB", fulfillment,
      items: { create: [{ title: "Cană", price: 50, qty: 2 }] },
      delivery: { create: { courierProvider: "SAMEDAY", method: "HOME", shippingCost: 20, pricingSource: "SAMEDAY", carrierCostAwbReported: awbReported } },
    },
  });
  const awbNumber = `1ONB${randomUUID().slice(0, 10).toUpperCase()}`;
  const awb = await db.courierAwb.create({
    data: {
      shipmentId: shipment.id, provider: "SAMEDAY", status: "CREATED", activeShipmentId: shipment.id, idempotencyKey: randomUUID(),
      clientReference: `ARTFEST-SHIPMENT-${shipment.id}`, awbNumber, codAmount, createdAt: new Date("2026-06-01T10:00:00Z"),
    },
  });
  return { order, shipment, awb };
}

test("oprit implicit: nicio așteptare, nicio operație", { skip }, async () => {
  assert.equal(cod.codSettlementConfig({}).enabled, false);
  assert.equal(cod.codSettlementConfig({ COD_SETTLEMENT_ENABLED: "true" }).enabled, false, "fără START_AT rămâne oprit");
  assert.deepEqual(await cod.syncCodCollections({ db }), { enabled: false, created: 0, updated: 0 });
  await assert.rejects(cod.importCodRemittance({ db, reference: "x", lines: [{ awbNumber: "a", amountCents: 1 }] }), { code: "cod_settlement_disabled" });
});

test("circuitul complet: estimat -> raportat -> încasat bancă -> decont -> plătit, fără dubluri", { skip }, async () => {
  const vendor = await newVendor();
  const { awb, order } = await shipmentWithAwb({ vendorId: vendor.id, salesChannel: "OWN_STORE" });
  const historyBefore = await db.order.findUnique({ where: { id: order.id } });

  const first = await cod.syncCodCollections({ db, config: ON, commissionOf: async () => 5 });
  assert.ok(first.created >= 1);
  await cod.syncCodCollections({ db, config: ON }); // a doua oară: nimic nou pentru același AWB
  const rows = await db.codCollection.findMany({ where: { courierAwbId: awb.id } });
  assert.equal(rows.length, 1);
  const c = rows[0];
  assert.deepEqual(
    [c.status, c.expectedCents, c.productsCents, c.customerShippingCents, c.shippingRetainedCents, c.vendorPayableCents, c.commissionCents, c.carrierCostCents, c.carrierCostSource, c.salesChannel],
    ["EXPECTED", 12000, 10000, 2000, 2000, 10000, 500, 1750, "AWB_REPORTED", "OWN_STORE"]
  );

  // livrarea NU face suma disponibilă: niciun decont posibil
  await db.shipment.update({ where: { id: awb.shipmentId }, data: { status: "DELIVERED" } });
  assert.equal(await cod.createSettlementDraft({ db, vendorId: vendor.id, config: ON }), null);

  const ref = `BRD-${randomUUID()}`;
  const imp = await cod.importCodRemittance({ db, reference: ref, lines: [{ awbNumber: awb.awbNumber, amount: "120,00" }, { awbNumber: "NECUNOSCUT-1", amountCents: 500 }], config: ON });
  assert.deepEqual(imp.summary, { MATCHED: 1, AMOUNT_MISMATCH: 0, DUPLICATE: 0, UNMATCHED: 1 });
  // același borderou din nou: idempotent; altă conținut cu aceeași referință: refuz
  assert.equal((await cod.importCodRemittance({ db, reference: ref, lines: [{ awbNumber: awb.awbNumber, amount: "120,00" }, { awbNumber: "NECUNOSCUT-1", amountCents: 500 }], config: ON })).alreadyImported, true);
  await assert.rejects(cod.importCodRemittance({ db, reference: ref, lines: [{ awbNumber: awb.awbNumber, amountCents: 1 }], config: ON }), { code: "remittance_reference_conflict" });
  assert.equal((await db.codCollection.findUnique({ where: { id: c.id } })).status, "REPORTED");
  assert.equal(await cod.createSettlementDraft({ db, vendorId: vendor.id, config: ON }), null, "raportat, dar neîncasat în bancă");

  // suma din bancă diferită: nimic disponibil
  const rem = imp.remittance;
  const wrong = await cod.confirmRemittanceBankReceipt({ db, remittanceId: rem.id, bankReceivedCents: 12000, bankReference: "OP-1", config: ON });
  assert.equal(wrong.mismatch, true);
  assert.equal((await db.codCollection.findUnique({ where: { id: c.id } })).status, "REPORTED");

  await db.codRemittance.update({ where: { id: rem.id }, data: { status: "IMPORTED" } }); // corecție Admin a extrasului
  const ok = await cod.confirmRemittanceBankReceipt({ db, remittanceId: rem.id, bankReceivedCents: 12500, bankReference: "OP-2", config: ON });
  assert.equal(ok.available, 1);
  assert.equal((await cod.confirmRemittanceBankReceipt({ db, remittanceId: rem.id, bankReceivedCents: 12500, bankReference: "OP-2", config: ON })).alreadyConfirmed, true);

  // două deconturi simultane: un singur câștigător, rambursul într-un singur decont
  const [s1, s2] = await Promise.all([
    cod.createSettlementDraft({ db, vendorId: vendor.id, config: ON }),
    cod.createSettlementDraft({ db: db2, vendorId: vendor.id, config: ON }),
  ]);
  const drafts = [s1, s2].filter(Boolean);
  assert.equal(drafts.length, 1);
  const s = drafts[0];
  assert.deepEqual([s.collectedCents, s.shippingRetainedCents, s.payableCents, s.commissionInfoCents, s.itemCount], [12000, 2000, 10000, 500, 1]);

  await assert.rejects(cod.markSettlementPaid({ db, settlementId: s.id, paidReference: "OP-V1", config: ON }), { code: "settlement_not_approved" });
  await cod.approveSettlement({ db, settlementId: s.id, actorId: "admin-1", config: ON });
  const paid = await cod.markSettlementPaid({ db, settlementId: s.id, paidReference: "OP-V1", actorId: "admin-1", config: ON });
  assert.equal(paid.status, "PAID");
  assert.equal((await cod.markSettlementPaid({ db, settlementId: s.id, paidReference: "OP-V1", config: ON })).status, "PAID", "idempotent");
  await assert.rejects(cod.cancelSettlement({ db, settlementId: s.id, config: ON }), { code: "settlement_already_paid" });
  assert.equal((await db.codCollection.findUnique({ where: { id: c.id } })).status, "SETTLED");
  assert.equal(await cod.createSettlementDraft({ db, vendorId: vendor.id, config: ON }), null, "nimic de decontat a doua oară");

  // borderoul unui alt import care repetă AWB-ul decontat: DUPLICATE, fără efect
  const dup = await cod.importCodRemittance({ db, reference: `BRD-${randomUUID()}`, lines: [{ awbNumber: awb.awbNumber, amountCents: 12000 }], config: ON });
  assert.equal(dup.summary.DUPLICATE, 1);
  assert.equal((await db.codCollection.findUnique({ where: { id: c.id } })).status, "SETTLED");

  const overview = await cod.listCodOverview({ db, vendorId: vendor.id });
  assert.equal(overview.summary.settledPayableCents, 10000);
  assert.equal(overview.summary.availablePayableCents, 0);
  // comanda (date istorice) neatinsă
  const historyAfter = await db.order.findUnique({ where: { id: order.id } });
  assert.deepEqual({ ...historyAfter, updatedAt: null }, { ...historyBefore, updatedAt: null });
});

test("sumă diferită în borderou -> MISMATCH, anulare decont -> rambursul revine disponibil", { skip }, async () => {
  const vendor = await newVendor();
  const a = await shipmentWithAwb({ vendorId: vendor.id });
  const b = await shipmentWithAwb({ vendorId: vendor.id });
  await cod.syncCodCollections({ db, config: ON, commissionOf: async () => null });
  const imp = await cod.importCodRemittance({ db, reference: `BRD-${randomUUID()}`, lines: [{ awbNumber: a.awb.awbNumber, amountCents: 12000 }, { awbNumber: b.awb.awbNumber, amountCents: 11000 }], config: ON });
  assert.deepEqual([imp.summary.MATCHED, imp.summary.AMOUNT_MISMATCH], [1, 1]);
  await cod.confirmRemittanceBankReceipt({ db, remittanceId: imp.remittance.id, bankReceivedCents: 23000, bankReference: "OP", config: ON });
  const cb = await db.codCollection.findFirst({ where: { courierAwbId: b.awb.id } });
  assert.equal(cb.status, "MISMATCH");
  const s = await cod.createSettlementDraft({ db, vendorId: vendor.id, config: ON });
  assert.equal(s.itemCount, 1, "doar cel potrivit");
  await cod.cancelSettlement({ db, settlementId: s.id, reason: "test", config: ON });
  const again = await cod.createSettlementDraft({ db, vendorId: vendor.id, config: ON });
  assert.equal(again.itemCount, 1);
});

test("AWB anulat / colet refuzat: fără încasare, fără decont", { skip }, async () => {
  const vendor = await newVendor();
  const a = await shipmentWithAwb({ vendorId: vendor.id });
  const b = await shipmentWithAwb({ vendorId: vendor.id });
  await cod.syncCodCollections({ db, config: ON, commissionOf: async () => null });
  await db.courierAwb.update({ where: { id: a.awb.id }, data: { status: "CANCELLED", activeShipmentId: null } });
  await db.shipment.update({ where: { id: b.shipment.id }, data: { status: "REFUSED" } });
  await cod.syncCodCollections({ db, config: ON });
  const [ca, cb] = await Promise.all([a, b].map((x) => db.codCollection.findFirst({ where: { courierAwbId: x.awb.id } })));
  assert.deepEqual([ca.status, cb.status], ["CANCELLED", "NOT_COLLECTED"]);
});

test("card + transport al furnizorului pe contul Artfest: cost avansat o singură dată, responsabil nestabilit, nimic reținut", { skip }, async () => {
  const vendor = await newVendor();
  const x = await shipmentWithAwb({ vendorId: vendor.id, paymentMethod: "CARD", codAmount: 0, fulfillment: "VENDOR_COURIER", awbReported: 17.5 });
  const y = await shipmentWithAwb({ vendorId: vendor.id, paymentMethod: "CARD", codAmount: 0, fulfillment: "ARTFEST_SAMEDAY", awbReported: 17.5 });
  await cod.syncCourierAdvancedCosts({ db, config: ON });
  await cod.syncCourierAdvancedCosts({ db, config: ON });
  const charges = await db.vendorCostCharge.findMany({ where: { orderId: { in: [x.order.id, y.order.id] } }, include: { recoveries: true } });
  assert.equal(charges.length, 1, "doar VENDOR_COURIER; ARTFEST_SAMEDAY a reținut deja transportul");
  assert.deepEqual([charges[0].kind, charges[0].amountCents, charges[0].responsibleParty, charges[0].recoveries.length], ["COURIER_ADVANCED", 1750, "UNDETERMINED", 0]);
  assert.equal(costs.CURRENT_COST_RULE_VERSION.includes("draft"), true);
});
