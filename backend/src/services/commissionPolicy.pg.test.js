// src/services/commissionPolicy.pg.test.js
//
// Politica de comision unică pe PostgreSQL REAL: activarea prin script (CLI), seed-ul care o păstrează,
// snapshot-urile scrise în tranzacție și citite înapoi (JSON), ledger-ul SALE, comenzile istorice,
// retururile și factura de comision (simulare). Rulează secvențial, într-o singură bază.
//
// OPT-IN: rulează doar cu COMMISSION_POLICY_PG_URL spre o bază LOCALĂ de test (host 127.0.0.1 / localhost,
// numele bazei conține „test”), cu schema completă aplicată. Altfel se sare. Fără rețea: fetch e blocat,
// mailerul real aruncă la orice trimitere, Stripe și SmartBill nu sunt apelate (factura e doar simulare).
//
//   COMMISSION_POLICY_PG_URL=postgresql://postgres@127.0.0.1:55447/commission_test \
//   node --experimental-test-module-mocks --test --test-concurrency=1 src/services/commissionPolicy.pg.test.js

import { test, mock, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const URL_ = process.env.COMMISSION_POLICY_PG_URL || "";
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
  NODE_ENV: "test",
});
for (const key of ["RESEND_API_KEY", "SMARTBILL_TOKEN", "OPENAI_API_KEY"]) process.env[key] = "";

const skip = safe ? false : "COMMISSION_POLICY_PG_URL lipsește sau nu e o bază locală de test";
const BACKEND = fileURLToPath(new URL("../../", import.meta.url));
const DAY = 86400000;
const days = (n) => new Date(Date.now() + n * DAY);
const num = (v) => Number(v);

let db;
let orders; // routes/vendorOrdersRoutes.js
let refundLedger;
let snapshotSvc;
let seedSvc;

/** Scriptul de activare, ca proces separat (exact cum îl rulează omul), pe baza de test. */
function activationCli(...args) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["scripts/commissionPolicyActivation.mjs", ...args],
      { cwd: BACKEND, env: { ...process.env, DATABASE_URL: URL_, DIRECT_URL: URL_ }, timeout: 60000 },
      (error, stdout, stderr) => resolve({ code: error ? error.code ?? 1 : 0, out: `${stdout}${stderr}` })
    );
  });
}
const ENDPOINT = safe ? new URL(URL_).hostname.split(".")[0] : "";

before(async () => {
  if (skip) return;
  globalThis.fetch = async () => {
    throw new Error("rețea blocată în test");
  };
  const mailerUrl = new URL("../lib/mailer.js", import.meta.url).href;
  const real = await import(mailerUrl);
  mock.module(mailerUrl, {
    namedExports: Object.fromEntries(
      Object.keys(real).map((k) => [k, typeof real[k] === "function" ? () => Promise.reject(new Error(`mailer real apelat: ${k}`)) : real[k]])
    ),
  });

  ({ prisma: db } = await import("../db.js"));
  orders = await import("../routes/vendorOrdersRoutes.js");
  refundLedger = await import("./refundLedger.js");
  snapshotSvc = await import("./commissionSnapshot.js");
  seedSvc = await import("../../prisma/seed-subscription-plans.mjs");

  // bază curată pentru datele testului (doar tabelele atinse)
  await db.$executeRawUnsafe(
    `TRUNCATE "VendorEarningEntry", "ReturnRequestItem", "ReturnRequest", "ShipmentCommissionSnapshot", "ShipmentItem", "Shipment",
     "Order", "VendorSubscription", "VendorBilling", "Vendor", "SubscriptionPlan" CASCADE`
  );
});

after(async () => {
  if (!skip) await db.$disconnect();
});

/* ---------- date ---------- */

let seq = 0;
async function vendor(code, subscriptionStart = days(-60)) {
  const id = `v-${code}-${++seq}`;
  await db.vendor.create({ data: { id, displayName: `Magazin ${code}` } });
  const plan = await db.subscriptionPlan.findUnique({ where: { code } });
  await db.vendorSubscription.create({
    data: { id: `sub-${id}`, vendorId: id, planId: plan.id, status: "active", startAt: subscriptionStart, createdAt: subscriptionStart, endAt: days(300) },
  });
  return id;
}

async function setPlan(vendorId, code) {
  const plan = await db.subscriptionPlan.findUnique({ where: { code } });
  await db.vendorSubscription.updateMany({ where: { vendorId }, data: { planId: plan.id } });
}

/**
 * O comandă cu câte o expediere per vânzător, scrisă într-o tranzacție ca la checkout:
 * Order + Shipment + ShipmentItem + snapshot (dacă withSnapshot), cu termenii citiți din DB.
 * lines: { [vendorId]: [[pret, qty], ...] }; transport 15 lei / expediere.
 */
async function placeOrder(lines, { withSnapshot = true, placedAt = new Date() } = {}) {
  const vendorIds = Object.keys(lines);
  const termsOf = await snapshotSvc.loadCommissionTerms(vendorIds, { db });
  const orderId = `o-${++seq}`;
  const subtotal = vendorIds.reduce((t, v) => t + lines[v].reduce((s, [p, q]) => s + p * q, 0), 0);
  await db.$transaction(async (tx) => {
    await tx.order.create({
      data: {
        id: orderId, orderNumber: `T-${orderId}`, paymentMethod: "COD", subtotal, shippingTotal: 15 * vendorIds.length,
        total: subtotal + 15 * vendorIds.length, shippingAddress: {}, createdAt: placedAt,
      },
    });
    const snapshots = [];
    for (const vendorId of vendorIds) {
      const shipment = { id: `s-${orderId}-${vendorId}`, orderId, vendorId, price: 15, status: "DELIVERED", createdAt: placedAt };
      await tx.shipment.create({ data: shipment });
      const items = lines[vendorId].map(([price, qty], i) => ({
        id: `${shipment.id}-i${i}`, shipmentId: shipment.id, productId: `p-${vendorId}-${i}`, title: `Produs ${i}`, qty, price,
      }));
      await tx.shipmentItem.createMany({ data: items });
      if (withSnapshot) snapshots.push(snapshotSvc.buildCommissionSnapshot({ shipment, items, terms: termsOf(vendorId) }));
    }
    await snapshotSvc.saveCommissionSnapshots(tx, snapshots);
  });
  return orderId;
}

const BILLING = { vendorName: "Test", address: "Str. Test 1", email: "billing@test.invalid", contactPerson: "Test", phone: "0700000000" };
const shipmentId = (orderId, vendorId) => `s-${orderId}-${vendorId}`;
const snapshotRow = (orderId, vendorId) => db.shipmentCommissionSnapshot.findUnique({ where: { shipmentId: shipmentId(orderId, vendorId) } });
async function book(orderId, vendorId) {
  await orders.ensureSaleLedgerEntry({ vendorId, shipmentId: shipmentId(orderId, vendorId) });
  await orders.ensureSaleLedgerEntry({ vendorId, shipmentId: shipmentId(orderId, vendorId) }); // idempotent
  return db.vendorEarningEntry.findUnique({ where: { shipmentId: shipmentId(orderId, vendorId) } });
}
const policyOnBasic = async () => (await db.subscriptionPlan.findUnique({ where: { code: "basic" } })).meta?.commissionPolicy;

/* ---------- testele, în ordine (aceeași bază) ---------- */

const state = {};

test("seed: creează planurile, fără nicio activare a politicii", { skip }, async () => {
  const actions = await seedSvc.seedSubscriptionPlans(db, { log: () => {} });
  assert.deepEqual(actions.map((a) => a.action), ["created", "created", "created"]);
  assert.equal(await policyOnBasic(), undefined);

  state.basic = await vendor("basic");
  state.pro = await vendor("pro");
  state.business = await vendor("business");
  state.historical = await vendor("basic", days(-90));
});

test("scriptul de activare: simulare fără scriere; --apply refuză alt endpoint; programarea în viitor se salvează", { skip }, async () => {
  const from = days(2).toISOString();
  let r = await activationCli(`--from=${from}`);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Simulare: nu s-a scris nimic/);
  assert.equal(await policyOnBasic(), undefined);

  r = await activationCli(`--from=${from}`, "--apply", "--endpoint=ep-alt-endpoint");
  assert.notEqual(r.code, 0);
  assert.match(r.out, /--endpoint nu corespunde/);
  assert.equal(await policyOnBasic(), undefined);

  r = await activationCli(`--from=${days(-1).toISOString()}`, "--apply", `--endpoint=${ENDPOINT}`);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /trecut/);

  r = await activationCli(`--from=${from}`, "--apply", `--endpoint=${ENDPOINT}`);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual([(await policyOnBasic()).version, (await policyOnBasic()).effectiveFrom], ["2027-01-flat", from]);
  r = await activationCli();
  assert.match(r.out, /programată: 2027-01-flat/);
});

test("politica programată: comenzile de azi rămân pe politica actuală (Basic 12%, Pro 5%), cu snapshot", { skip }, async () => {
  state.legacyOrder = await placeOrder({ [state.basic]: [[100, 1], [50, 1]], [state.pro]: [[80, 1]] });
  const [b, p] = await Promise.all([snapshotRow(state.legacyOrder, state.basic), snapshotRow(state.legacyOrder, state.pro)]);
  assert.deepEqual([b.rulesVersion, b.commissionBps, num(b.commissionBase), num(b.commissionNet)], ["2026-12", 1200, 150, 18]);
  assert.deepEqual([p.rulesVersion, p.commissionBps, num(p.commissionNet)], ["2026-12", 500, 4]);
  assert.equal(b.earning.commissionFlat, false);
});

test("seed rulat din nou: păstrează activarea programată și nu schimbă procentele planurilor", { skip }, async () => {
  const before = await db.subscriptionPlan.findMany({ orderBy: { code: "asc" } });
  const actions = await seedSvc.seedSubscriptionPlans(db, { log: () => {} });
  assert.deepEqual(actions.map((a) => a.action), ["unchanged", "unchanged", "unchanged"]);
  // meta schimbat din afară: seed-ul îl readuce la configurație, dar activarea rămâne
  const basic = before.find((p) => p.code === "basic");
  await db.subscriptionPlan.update({ where: { id: basic.id }, data: { meta: { ...basic.meta, termsVersion: "modificat-manual" } } });
  const again = await seedSvc.seedSubscriptionPlans(db, { log: () => {} });
  assert.deepEqual(again.find((a) => a.code === "basic"), { code: "basic", action: "updated", fields: ["meta"] });
  const after = await db.subscriptionPlan.findMany({ orderBy: { code: "asc" } });
  assert.deepEqual(after.find((p) => p.code === "basic").meta, basic.meta);
  assert.deepEqual(after.map((p) => [p.code, p.commissionBps, p.meta?.commissions]), before.map((p) => [p.code, p.commissionBps, p.meta?.commissions]));
});

test("comandă istorică, fără snapshot: rămâne pe regula de la data ei", { skip }, async () => {
  state.historicalOrder = await placeOrder({ [state.historical]: [[100, 1]] }, { withSnapshot: false, placedAt: days(-40) });
  assert.equal(await snapshotRow(state.historicalOrder, state.historical), null);
});

test("activare acum (CLI): comenzile noi au Basic 5%, Pro 0%, Business 0%, snapshot în aceeași tranzacție", { skip }, async () => {
  const r = await activationCli("--from=now", "--apply", `--endpoint=${ENDPOINT}`);
  assert.equal(r.code, 0, r.out);
  assert.match((await activationCli()).out, /în vigoare: 2027-01-flat/);

  state.flatOrder = await placeOrder({
    [state.basic]: [[100, 2], [50, 1]],
    [state.pro]: [[80, 1]],
    [state.business]: [[60, 1]],
  });
  const rows = await Promise.all([state.basic, state.pro, state.business].map((v) => snapshotRow(state.flatOrder, v)));
  assert.deepEqual(
    rows.map((s) => [s.planCode, s.rulesVersion, s.artfestOrdersBps, s.ownOrdersBps, s.commissionBps, num(s.commissionBase), num(s.commissionNet), num(s.vendorNet)]),
    [
      ["basic", "2027-01-flat", 500, 500, 500, 250, 12.5, 237.5],
      ["pro", "2027-01-flat", 0, 0, 0, 80, 0, 80],
      ["business", "2027-01-flat", 0, 0, 0, 60, 0, 60],
    ]
  );
  // JSON-ul din snapshot (citit de ledger și retururi) păstrează politica
  assert.deepEqual([rows[0].earning.commissionFlat, rows[0].earning.commissionPolicyVersion], [true, "2027-01-flat"]);
  assert.equal(rows[0].attributionSource, "ARTFEST");

  // o eroare în tranzacție nu lasă snapshot fără comandă
  await assert.rejects(() => placeOrder({ [state.basic]: [] }), /commission_snapshot_items_missing/);
  assert.equal(await db.shipmentCommissionSnapshot.count(), 5);
});

test("ledger SALE: fiecare comandă cu procentul de la plasare (veche 12%, istorică 12%, nouă 5% / 0%)", { skip }, async () => {
  const sales = {
    legacyBasic: await book(state.legacyOrder, state.basic),
    legacyPro: await book(state.legacyOrder, state.pro),
    historical: await book(state.historicalOrder, state.historical),
    flatBasic: await book(state.flatOrder, state.basic),
    flatPro: await book(state.flatOrder, state.pro),
    flatBusiness: await book(state.flatOrder, state.business),
  };
  assert.deepEqual(
    Object.fromEntries(Object.entries(sales).map(([k, e]) => [k, [num(e.itemsNet), num(e.commissionNet), num(e.vendorNet)]])),
    {
      legacyBasic: [150, 18, 132],
      legacyPro: [80, 4, 76],
      historical: [100, 12, 88],
      flatBasic: [250, 12.5, 237.5],
      flatPro: [80, 0, 80],
      flatBusiness: [60, 0, 60],
    }
  );
  assert.equal(await db.vendorEarningEntry.count({ where: { type: "SALE" } }), 6);
  state.ledgerBefore = JSON.stringify(await db.vendorEarningEntry.findMany({ orderBy: { id: "asc" } }));
  state.snapshotsBefore = JSON.stringify(await db.shipmentCommissionSnapshot.findMany({ orderBy: { shipmentId: "asc" } }));
});

test("după plasare: upgrade, downgrade și anularea politicii (CLI --clear --force) nu schimbă nimic din ce există", { skip }, async () => {
  await setPlan(state.basic, "business");
  await setPlan(state.pro, "basic");
  let r = await activationCli("--clear", "--apply", `--endpoint=${ENDPOINT}`);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /--force/);
  r = await activationCli("--clear", "--force", "--apply", `--endpoint=${ENDPOINT}`);
  assert.equal(r.code, 0, r.out);
  assert.equal(await policyOnBasic(), undefined);

  for (const [orderId, vendorId, expected] of [
    [state.flatOrder, state.basic, 12.5], [state.flatOrder, state.pro, 0], [state.legacyOrder, state.basic, 18], [state.historicalOrder, state.historical, 12],
  ]) {
    const earning = await orders.computeVendorEarningForShipment({ vendorId, shipmentId: shipmentId(orderId, vendorId) });
    assert.equal(num(earning.commissionNet), expected, `${orderId} ${vendorId}`);
  }
  assert.equal(JSON.stringify(await db.vendorEarningEntry.findMany({ orderBy: { id: "asc" } })), state.ledgerBefore);
  assert.equal(JSON.stringify(await db.shipmentCommissionSnapshot.findMany({ orderBy: { shipmentId: "asc" } })), state.snapshotsBefore);

  // reactivată (pentru testele următoare)
  r = await activationCli("--from=now", "--apply", `--endpoint=${ENDPOINT}`);
  assert.equal(r.code, 0, r.out);
});

async function closedReturn(orderId, vendorId, quantities) {
  const sid = shipmentId(orderId, vendorId);
  const id = `rr-${++seq}`;
  await db.returnRequest.create({
    data: {
      id, orderId, vendorId, originalShipmentId: sid, status: "CLOSED", reasonCode: "test", createdAt: new Date(Date.now() + seq),
      items: { create: Object.entries(quantities).map(([index, qty]) => ({ shipmentItemId: `${sid}-i${index}`, title: `Produs ${index}`, qty, price: 0 })) },
    },
  });
  return db.$transaction((tx) => refundLedger.recordReturnRefunds(tx, { shipmentId: sid }));
}

test("retur parțial și apoi integral pe comanda nouă (Basic 5%): valorile de la plasare, total zero", { skip }, async () => {
  const sid = shipmentId(state.flatOrder, state.basic);
  let res = await closedReturn(state.flatOrder, state.basic, { 0: 1 });
  assert.deepEqual(res.created.map((e) => [num(e.itemsNet), num(e.commissionNet), num(e.vendorNet)]), [[-100, -5, -95]]);
  assert.equal(res.isFull, false);
  res = await closedReturn(state.flatOrder, state.basic, { 0: 1, 1: 1 });
  assert.equal(res.isFull, true);
  const all = await db.vendorEarningEntry.findMany({ where: { OR: [{ shipmentId: sid }, { meta: { path: ["refShipmentId"], equals: sid } }] } });
  for (const field of ["itemsNet", "commissionNet", "vendorNet"]) {
    assert.equal(Math.round(all.reduce((t, e) => t + num(e[field]), 0) * 100) / 100 + 0, 0, field);
  }
  assert.equal((await db.shipment.findUnique({ where: { id: sid } })).status, "RETURNED");
});

test("retur pe comanda veche după activare: rămâne pe procentul vechi (12%)", { skip }, async () => {
  const res = await closedReturn(state.legacyOrder, state.basic, { 0: 1 });
  assert.deepEqual(res.created.map((e) => num(e.commissionNet)), [-12]);
});

test("factura de comision (simulare): Business fără factură zero; Basic facturat la 5%", { skip }, async () => {
  const { generateVendorCommissionInvoice } = await import("./vendorCommissionInvoiceService.js");
  await db.vendorBilling.createMany({ data: [state.pro, state.business].map((vendorId) => ({ vendorId, ...BILLING })) });
  for (const vendorId of [state.business]) { // Pro a trecut pe Basic în testul de upgrade
    const result = await generateVendorCommissionInvoice({ vendorId, periodFrom: days(-1), periodTo: days(1), dryRun: true });
    assert.equal(result.status, "SKIPPED_NO_COMMISSION");
  }
  // vânzător nou pe Basic, comandă sub politica unică, fără retur
  const v = await vendor("basic");
  await db.vendorBilling.create({ data: { vendorId: v, ...BILLING } });
  const orderId = await placeOrder({ [v]: [[200, 1]] });
  await book(orderId, v);
  const result = await generateVendorCommissionInvoice({ vendorId: v, periodFrom: days(-1), periodTo: days(1), dryRun: true });
  assert.deepEqual([result.status, num(result.commissionNet)], ["DRY_RUN", 10]);
  assert.equal(await db.vendorEarningEntry.count({ where: { payoutId: { not: null } } }), 0, "simularea nu leagă nimic de o factură");
});
