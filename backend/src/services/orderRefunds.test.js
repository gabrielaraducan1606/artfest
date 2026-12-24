// Rambursarea comenzilor CARD: zero / unul / mai mulți vânzători, eșecuri Stripe, reluare, Dashboard.
// DB și Stripe simulate, codul real de producție. Concurența pe rânduri reale: orderFinance.pg.test.js.
//
// Rulare: npm run test:backend:file -- src/services/orderRefunds.test.js

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:5";
// furnizorul de email e simulat mai jos: niciun email real
process.env.MAIL_PROVIDER = "resend";
process.env.RESEND_API_KEY = "re_test";
process.env.SMTP_USER_NOREPLY ||= "noreply@example.com";

import { test, mock, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { installOrderFinanceDb } from "../testkit/fakeOrderFinance.js";
import { createStripeMoney } from "../testkit/fakeStripeMoney.js";

const ORDER = "o1";
const restores = [];
let db, rows, money, notices, emails, delivered, restocked;
let refunds, sync, view, block, finance, guards, returnPlan;

const dbProxy = new Proxy({}, { get: (_t, key) => db[key] });
const match = (row, where = {}) =>
  Object.entries(where).every(([k, c]) => (c && typeof c === "object" ? ("not" in c ? (row[k] ?? null) !== c.not : "in" in c ? c.in.includes(row[k]) : true) : (row[k] ?? null) === c));

function makeDb({ vendors, status = "PENDING", orderStatus = "PAID", ledger = true, amountEach }) {
  const order = {
    id: ORDER, orderNumber: "AF-1", userId: "u1", paymentMethod: "CARD", status: orderStatus, paidAt: new Date(), currency: "RON",
    stripeChargeId: "ch_1", adminNotes: "", customerEmail: "client@example.com", total: 150, invoiceNumber: null, user: { email: "client@example.com" },
  };
  const shipments = vendors.map((v) => ({
    id: `s_${v}`, orderId: ORDER, vendorId: v, status, direction: "OUTBOUND", cancelReason: null,
    items: [{ id: `i_${v}`, productId: `p_${v}`, qty: 1 }], vendor: { id: v, displayName: `Atelier ${v}`, stripeAccountId: `acct_${v}` },
  }));
  const entries = ledger
    ? vendors.map((v) => ({
        id: `sale_${v}`, vendorId: v, orderId: ORDER, shipmentId: `s_${v}`, type: "SALE", currency: "RON",
        itemsNet: 100, commissionNet: 10, vendorNet: 90, stripeTransferId: `tr_${v}`, meta: {}, amountEach,
      }))
    : [];
  const full = () => ({ ...order, shipments: shipments.map((s) => ({ ...s })) });
  const none = { findUnique: async () => null, findFirst: async () => null, findMany: async () => [], count: async () => 0 };
  const it = {
    _: { order, shipments, entries, invoices: [], events: [] },
    order: {
      findUnique: async () => full(),
      findFirst: async ({ where }) => (match(order, where) ? full() : null),
      findMany: async () => [{ ...full(), vendorEarningEntries: entries.filter((e) => e.stripeTransferId), orderTransfers: rows.orderTransfer, orderRefunds: rows.orderRefund }],
      update: async ({ data }) => Object.assign(order, data),
    },
    shipment: {
      findMany: async () => shipments.map((s) => ({ ...s })),
      findUnique: async ({ where }) => ({ ...shipments.find((s) => s.id === where.id) }),
      update: async ({ where, data }) => {
        if (it.failShipment === where.id) throw new Error("db down");
        return Object.assign(shipments.find((s) => s.id === where.id), data);
      },
    },
    vendorEarningEntry: {
      findMany: async ({ where }) => entries.filter((e) => match(e, where)),
      findUnique: async ({ where }) => entries.find((e) => match(e, where)) || null,
      findFirst: async ({ where }) => entries.find((e) => match(e, where)) || null,
      create: async ({ data }) => (entries.push(data), data),
    },
    influencerEarningEntry: none, vendorReferralEarningEntry: none, courierAwb: none,
    vendor: { findMany: async ({ where }) => [{ id: "other", stripeAccountId: "acct_other" }].filter((v) => where.stripeAccountId.in.includes(v.stripeAccountId)) },
    user: { findMany: async () => [{ id: "admin1" }] },
    invoice: { findMany: async () => it._.invoices },
    emailLog: {
      create: async ({ data }) => {
        if (it.failEmail) throw new Error("db down");
        if (emails.some((e) => e.id === data.id)) throw Object.assign(new Error("unique"), { code: "P2002" });
        emails.push({ createdAt: new Date(), ...data });
        return { id: data.id };
      },
      findFirst: async ({ where }) => emails.find((e) => match(e, where)) || null,
      update: async ({ where, data }) => Object.assign(emails.find((e) => e.id === where.id), data),
      updateMany: async ({ where, data }) => {
        const found = emails.filter((e) => e.id === where.id && where.OR.some((c) => e.status === c.status && (!c.createdAt || e.createdAt < c.createdAt.lt)));
        found.forEach((e) => Object.assign(e, data));
        return { count: found.length };
      },
    },
    stripeEvent: { findMany: async () => it._.events },
    // tranzacțiile trec pe rând, ca la blocarea comenzii cu FOR UPDATE
    $transaction: (cb) => {
      const run = queue.then(() => cb(it));
      queue = run.catch(() => {});
      return run;
    },
  };
  let queue = Promise.resolve();
  rows = installOrderFinanceDb(it);
  return it;
}

/** Comandă de 150 lei: `transfers` = vânzător -> bani transferați în Stripe. */
function seed({ vendors = ["a"], transfers = {}, ...options } = {}) {
  db = makeDb({ vendors, ...options });
  money = createStripeMoney({ orderId: ORDER, amount: 15000, disputed: options.disputed });
  for (const [vendor, cents] of Object.entries(transfers)) money.addTransfer(vendor, cents);
}

const refund = async (extra = {}) =>
  refunds.refundCardOrderFully({ order: await db.order.findUnique(), actor: "admin@test", prisma: db, stripe: money.stripe, ...extra });
const event = () => sync.syncOrderRefunds({ prisma: db, stripe: money.stripe, chargeId: "ch_1" });
const op = () => rows.orderRefund.at(-1);
const shipment = (v) => db._.shipments.find((s) => s.id === `s_${v}`);
const net = (v, field = "commissionNet") => db._.entries.filter((e) => e.vendorId === v).reduce((t, e) => t + Number(e[field]), 0);
const sent = () => emails.map((e) => e.template.replace("order_refund_", ""));
const alerts = () => notices.filter((n) => n.meta.kind === "order_finance_issue");
const age = (row) => { row.updatedAt = new Date(Date.now() - 6 * 60 * 1000); };

before(async () => {
  const reg = (spec, namedExports) => restores.push(mock.module(spec, { namedExports }));
  reg("../db.js", { prisma: dbProxy });
  restores.push(mock.module("resend", { namedExports: { Resend: class { emails = { send: async (m) => (delivered.push(m), { data: { id: "m1" }, error: null }) }; } } }));
  reg("../lib/stripe.js", { stripe: {} });
  reg("./notifications.js", {
    ...(await import("./notifications.js")),
    createUserNotification: async (id, n) => notices.some((x) => x.dedupeKey === n.dedupeKey) || notices.push({ id, ...n }),
    createVendorNotification: async (id, n) => notices.some((x) => x.dedupeKey === n.dedupeKey) || notices.push({ id, ...n }),
  });
  reg("./stockRestore.js", { ...(await import("./stockRestore.js")), restoreStockFromItems: async (_tx, items) => restocked.push(...items.map((i) => i.id)) });
  const actualLedger = await import("./refundLedger.js");
  reg("./refundLedger.js", { ...actualLedger, loadReturnRefundPlan: async () => returnPlan, recordReturnRefunds: async () => {} });

  refunds = await import("./orderRefundService.js");
  sync = await import("./orderRefundSync.js");
  view = await import("./orderFinanceView.js");
  finance = await import("./orderFinance.js");
  block = await import("./orderPaymentBlock.js");
  guards = await import("./orderPaymentGuards.js");
});
after(() => restores.forEach((m) => m.restore()));
beforeEach(() => {
  notices = [];
  emails = [];
  delivered = [];
  restocked = [];
});

/* ---------- A-C: cine a primit bani ---------- */

test("fără transferuri confirmate în Stripe: clientul primește brutul (150), comanda se închide complet", async () => {
  seed({ ledger: false });
  const { status, body } = await refund();
  assert.equal(status, 200);
  assert.deepEqual([body.refundedAmount, body.refundStatus, money.refunded(), money.calls.reversals], [150, "succeeded", 15000, 0]);
  assert.deepEqual([shipment("a").status, db._.order.status, op().status, op().amountCents], ["REFUSED", "CANCELLED", "SUCCEEDED", 15000]);
  assert.deepEqual(restocked, ["i_a"]);
  assert.match(db._.order.adminNotes, /admin@test\] Refund Stripe re_\w+ — 150\.00 RON/);
  assert.deepEqual([emails.length, notices.map((n) => n.id).sort()], [1, ["a", "u1"]]);
});

test("mai mulți vânzători: fiecare transfer e recuperat integral, apoi clientul; ledger net zero", async () => {
  seed({ vendors: ["a", "b"], transfers: { a: 9000, b: 5500 } });
  const { body } = await refund();
  assert.equal(body.ok, true);
  assert.deepEqual(money.transfers.map((t) => t.amount_reversed), [9000, 5500]);
  assert.equal(money.refunded(), 15000);
  assert.deepEqual([net("a"), net("b"), net("a", "vendorNet")], [0, 0, 0]);
  assert.deepEqual(rows.orderTransferReversal.map((r) => [r.status, r.amountCents]), [["SUCCEEDED", 9000], ["SUCCEEDED", 5500]]);
});

test("transfer existent în Stripe, dar lipsă din Neon: se recuperează și el", async () => {
  seed({ vendors: ["a", "b"], transfers: { a: 9000, b: 5500 } });
  db._.entries.splice(1, 1);
  await refund();
  assert.deepEqual(money.transfers.map((t) => t.amount_reversed), [9000, 5500]);
  assert.deepEqual([shipment("a").status, shipment("b").status], ["REFUSED", "REFUSED"]);
});

test("reversări și rambursări anterioare: se ia doar restul; comanda livrată devine RETURNED, fără stoc", async () => {
  seed({ transfers: { a: 9000 }, status: "DELIVERED" });
  money.transfers[0].amount_reversed = 4000;
  money.dashboardRefund(5000);
  await refund();
  assert.equal(money.transfers[0].reversals[0].amount, 5000);
  assert.deepEqual([money.refunds.at(-1).amount, money.refunded()], [10000, 15000]);
  assert.deepEqual([shipment("a").status, db._.order.status, restocked], ["RETURNED", "PAID", []]);
});

test("rezultat neclar sau Stripe indisponibil: nimic nu se mișcă; transferul altui vânzător nu încurcă", async () => {
  seed({ ledger: false });
  money.addTransfer("x", 5000, { metadata: {}, transfer_group: null, source_transaction: null, destination: "acct_unknown" });
  let res = await refund();
  assert.deepEqual([res.status, res.body.error, money.refunded(), op().status], [409, "transfers_ambiguous", 0, "FAILED"]);

  money.fail.read = true;
  res = await refund();
  assert.deepEqual([res.status, res.body.error], [503, "stripe_unavailable"]);
  money.fail.read = null;

  money.transfers[0].destination = "acct_other";
  assert.equal((await refund()).status, 200);
  assert.deepEqual([money.refunded(), money.transfers[0].amount_reversed], [15000, 0]);
});

test("plată contestată la bancă: rambursarea nu pornește", async () => {
  seed({ ledger: false, disputed: true });
  assert.equal((await refund()).body.error, "payment_disputed");
  assert.equal(rows.orderRefund.length, 0);
});

/* ---------- eșecuri și reluare ---------- */

test("vânzător fără fonduri: clientul nu e plătit din banii Artfest; primul vânzător nu se recuperează de două ori", async () => {
  seed({ vendors: ["a", "b"], transfers: { a: 9000, b: 5500 } });
  const original = money.stripe.transfers.createReversal;
  money.stripe.transfers.createReversal = async (id, ...args) => {
    if (id === "tr_b") money.fail.reversal = "insufficient";
    return original(id, ...args);
  };
  const { status, body } = await refund();
  assert.deepEqual([status, body.error, body.operationStatus, money.refunded()], [409, "vendor_insufficient_funds", "BLOCKED", 0]);
  assert.match(body.message, /NU a fost rambursat/);
  assert.deepEqual([shipment("a").status, net("a"), emails.length], ["PENDING", 10, 0]);
  // comanda rămâne închisă pentru transferuri noi
  assert.ok(await finance.findOrderRefund(db, ORDER));

  money.stripe.transfers.createReversal = original;
  assert.equal((await refund()).status, 200);
  assert.deepEqual([money.transfers.map((t) => t.amount_reversed), money.refunded(), money.calls.reversals], [[9000, 5500], 15000, 2]);
  assert.equal(rows.orderRefund.length, 1, "aceeași operațiune reluată");
});

test("soldul vânzătorului se verifică înainte: Stripe ar accepta recuperarea pe minus, pe riscul Artfest", async () => {
  seed({ transfers: { a: 14500 } });
  money.balances.acct_a = 14499;
  let r = await refund();
  assert.deepEqual([r.status, r.body.error, r.body.operationStatus, money.calls.reversals, money.refunded()], [409, "vendor_insufficient_funds", "BLOCKED", 0, 0]);

  money.balances.acct_a = null; // Stripe nu răspunde: soldul necunoscut nu e „suficient”
  r = await refund();
  assert.deepEqual([r.body.error, money.calls.reversals, money.refunded()], ["vendor_balance_unavailable", 0, 0]);

  money.balances.acct_a = 14500;
  r = await refund();
  assert.deepEqual([r.status, money.transfers[0].amount_reversed, money.refunded()], [200, 14500, 15000]);
});

test("timeout la recuperare sau la rambursare: rezultatul se verifică, banii nu se mută de două ori", async () => {
  for (const [step, executed] of [["reversal", true], ["reversal", false], ["refund", true], ["refund", false]]) {
    seed({ transfers: { a: 14500 } });
    money.fail[step] = executed ? "timeout_after" : "timeout";
    const first = await refund();
    assert.deepEqual([first.status, op().status], [409, "BLOCKED"], `${step} ${executed}`);
    assert.match(first.body.error, /outcome_unknown$/);
    assert.equal((await refund()).status, 200);
    assert.deepEqual([money.transfers[0].amount_reversed, money.refunded(), money.refunds.length, op().status], [14500, 15000, 1, "SUCCEEDED"], `${step} ${executed}`);
    assert.equal(shipment("a").status, "REFUSED");
  }
});

test("recuperat de la vânzător, apoi rambursarea respinsă de Stripe: evidența rămâne, reluarea plătește clientul", async () => {
  seed({ transfers: { a: 14500 } });
  money.fail.refund = "refused";
  const first = await refund();
  assert.deepEqual([first.body.error, op().status, rows.orderTransferReversal[0].status], ["client_refund_failed", "BLOCKED", "SUCCEEDED"]);
  assert.equal((await refund()).status, 200);
  assert.deepEqual([money.refunded(), money.calls.reversals], [15000, 1]);
});

test("DB cade după Stripe: banii nu se repetă, reluarea închide doar ce lipsește", async () => {
  seed({ vendors: ["a", "b"], transfers: { a: 9000, b: 5500 } });
  db.failShipment = "s_b";
  const first = await refund();
  assert.deepEqual([first.body.dbReversalNeedsAttention, shipment("a").status, shipment("b").status], [true, "REFUSED", "PENDING"]);
  db.failShipment = null;
  const second = await refund();
  assert.deepEqual([second.body.dbReversalNeedsAttention, shipment("b").status, net("b")], [false, "REFUSED", 0]);
  assert.deepEqual([money.refunds.length, money.calls.reversals, restocked.sort(), emails.length], [1, 2, ["i_a", "i_b"], 1]);
});

test("cereri simultane și clicuri repetate: o singură rambursare", async () => {
  seed({ transfers: { a: 14500 } });
  const results = await Promise.all([refund(), refund(), refund({ source: "CUSTOMER" })]);
  assert.equal(results.filter((r) => r.status === 200).length, 1);
  assert.ok(results.filter((r) => r.status !== 200).every((r) => r.body.error === "refund_in_progress"));
  assert.equal((await refund()).body.alreadyRefundedByStripe, true);
  assert.deepEqual([money.refunds.length, money.calls.reversals, rows.orderRefund.length, emails.length], [1, 1, 1, 1]);
});

/* ---------- pending ---------- */

test("sold Artfest insuficient: în așteptare, distinct de finalizat; apoi confirmat sau eșuat prin webhook", async () => {
  for (const outcome of ["succeeded", "failed"]) {
    seed({ ledger: false });
    notices = [];
    emails = [];
    money.fail.refund = "pending";
    const { body } = await refund();
    assert.deepEqual([body.refundStatus, op().status, op().completedAt], ["pending", "PENDING", null]);
    assert.match(body.message, /în așteptare/);
    assert.equal((await refund()).body.refundStatus, "pending");
    assert.equal(money.refunds.length, 1, "repetarea nu creează altă rambursare");
    await event();
    assert.deepEqual(sent(), ["pending"], "clientul află doar că e în curs");
    assert.match(emails[0].subject, /în curs/);
    assert.equal(await block.customerRefundStatus(db, db._.order), "PENDING");

    Object.assign(money.refunds[0], { status: outcome, failure_reason: outcome === "failed" ? "expired_or_canceled_card" : undefined });
    await event();
    await event();
    assert.equal(money.refunds.length, 1, "webhook-ul nu mută bani");
    if (outcome === "succeeded") {
      assert.equal(op().status, "SUCCEEDED");
      assert.deepEqual(sent(), ["pending", "succeeded"]);
      assert.equal(await block.customerRefundStatus(db, db._.order), "SUCCEEDED");
      continue;
    }
    assert.deepEqual([op().status, op().blockCode], ["BLOCKED", "client_refund_failed"]);
    assert.deepEqual([sent(), alerts().length, alerts()[0].title], [["pending", "failed"], 1, "Rambursare eșuată - comanda AF-1"]);
    assert.match(alerts()[0].body, /150\.00 RON \(re_\w+\) a eșuat\. Motiv: cardul a expirat sau a fost anulat\. Clientul NU a primit banii/);
    assert.equal(await block.customerRefundStatus(db, db._.order), "REVIEW");
    assert.match((await view.loadOrderFinance({ prisma: db, stripe: money.stripe, orderId: ORDER })).operation.reason, /Motiv: cardul a expirat/);
    // reluare: cheie nouă, altfel Stripe ar întoarce rambursarea eșuată
    assert.equal((await refund()).status, 200);
    assert.deepEqual([money.refunds.length, money.refunded(), op().status], [2, 15000, "SUCCEEDED"]);
    await event();
    assert.equal(op().status, "SUCCEEDED", "eșecul încercării vechi nu o atinge pe cea nouă");
    assert.deepEqual([sent(), alerts().length], [["pending", "failed", "succeeded"], 1]);
  }
});

test("webhookul confirmă înaintea răspunsului cererii: un singur email, cel final", async () => {
  for (const outcome of ["succeeded", "failed"]) {
    seed({ ledger: false });
    emails = [];
    notices = [];
    const create = money.stripe.refunds.create;
    money.stripe.refunds.create = async (...args) => {
      money.fail.refund = "pending";
      const answer = await create(...args);
      money.refunds[0].status = outcome;
      await event();
      return answer; // cererea primește starea veche, „pending”
    };
    const { status } = await refund();
    await event();
    const done = outcome === "succeeded";
    // clientul nu a apucat să afle de rambursare: eșecul ajunge doar la Admin
    assert.deepEqual([status, op().status, sent(), alerts().length], done ? [200, "SUCCEEDED", ["succeeded"], 0] : [409, "BLOCKED", [], 1], outcome);
  }
});

test("backend oprit între salvarea stării și mesaje: evenimentul reluat le trimite, o singură dată", async () => {
  seed({ ledger: false });
  money.fail.refund = "pending";
  await refund();
  Object.assign(money.refunds[0], { status: "failed", failure_reason: "declined" });
  // starea ajunge în Neon, apoi procesul se oprește
  await finance.settleRefund(db, op(), "FAILED", money.refunds[0]);
  assert.deepEqual([sent(), alerts().length], [["pending"], 0]);
  await event();
  await event();
  assert.deepEqual([sent(), alerts().length, money.refunds.length], [["pending", "failed"], 1, 1]);

  // trimitere întreruptă sau eșuată: se reia la următorul eveniment; una recentă, în curs, nu
  emails[1].status = "QUEUED";
  await event();
  assert.equal(emails[1].status, "QUEUED");
  emails[1].createdAt = new Date(Date.now() - 11 * 60 * 1000);
  await event();
  assert.equal(emails[1].status, "SENT");
  assert.deepEqual([emails.length, delivered.map((m) => String(m.to))], [2, Array(3).fill("client@example.com")]);
});

test("anularea clientului cu rambursare nereușită: Adminul e avertizat, clientul nu primește confirmare", async () => {
  seed({ transfers: { a: 14500 } });
  money.balances.acct_a = 0;
  const { status } = await refund({ source: "CUSTOMER" });
  assert.deepEqual([status, sent(), money.refunds.length, alerts().length], [409, [], 0, 1]);
  assert.match(alerts()[0].body, /150\.00 RON nu s-a făcut.*fonduri suficiente/s);
});

test("avans ramburs: un eșec la bancă ajunge la Admin, comanda rămâne neatinsă", async () => {
  seed({ ledger: false });
  Object.assign(db._.order, { paymentMethod: "COD", stripeChargeId: null });
  Object.assign(money.charge.metadata, { kind: "deposit_payment" });
  const row = money.dashboardRefund(2000, "succeeded");
  Object.assign(row.metadata, { kind: "admin_deposit_refund", orderId: ORDER });
  assert.deepEqual([await event(), alerts().length], [{ handled: false }, 0]);
  row.status = "failed";
  await event();
  await event();
  assert.deepEqual([alerts().length, rows.orderRefund.length, sent(), shipment("a").status], [1, 0, [], "PENDING"]);
  assert.match(alerts()[0].body, /20\.00 RON/);
});

test("rambursare finalizată care eșuează ulterior la bancă: redevine problemă de rezolvat", async () => {
  for (const dashboard of [false, true]) {
    seed({ ledger: false });
    emails = [];
    notices = [];
    if (dashboard) money.dashboardRefund(15000), await event();
    else await refund();
    money.refunds[0].status = "failed";
    await event();
    assert.deepEqual([op().status, op().blockCode, sent(), alerts().length], ["BLOCKED", "client_refund_failed", ["succeeded", "failed"], 1]);
  }
});

/* ---------- Stripe Dashboard ---------- */

test("rambursată integral din Dashboard, fără transferuri: se sincronizează o singură dată, fără bani mutați", async () => {
  seed({ ledger: false });
  money.dashboardRefund(15000);
  await event();
  await event();
  assert.deepEqual([rows.orderRefund.length, op().source, op().status, money.refunds.length], [1, "STRIPE_DASHBOARD", "SUCCEEDED", 1]);
  assert.deepEqual([shipment("a").status, db._.order.status, restocked, emails.length], ["REFUSED", "CANCELLED", ["i_a"], 1]);
});

test("Dashboard, cu bani la vânzător sau colet expediat: blocat pentru Admin; butonul finalizează fără a doua rambursare", async () => {
  for (const [options, code] of [[{ transfers: { a: 14500 } }, "vendor_recovery_needed"], [{ ledger: false, status: "IN_TRANSIT" }, "manual_close_needed"]]) {
    seed(options);
    const before = shipment("a").status;
    money.dashboardRefund(15000);
    await event();
    await event();
    assert.deepEqual([op().status, op().blockCode, shipment("a").status, money.calls.reversals], ["BLOCKED", code, before, 0]);
    const { status, body } = await refund();
    assert.deepEqual([status, body.alreadyRefundedByStripe, money.refunds.length, op().status, shipment("a").status], [200, true, 1, "SUCCEEDED", "REFUSED"]);
    if (options.transfers) assert.equal(money.transfers[0].amount_reversed, 14500);
    assert.equal(sent().at(-1), "succeeded", "clientul e anunțat când Adminul închide rambursarea");
  }
});

test("rambursare parțială din Dashboard: înregistrată, comanda și stocul neatinse, restul rămâne rambursabil", async () => {
  seed({ ledger: false });
  money.dashboardRefund(3000);
  await event();
  await event();
  assert.deepEqual([rows.orderRefund.length, op().scope, op().status], [1, "PARTIAL", "SUCCEEDED"]);
  assert.deepEqual([shipment("a").status, db._.order.status, restocked, emails.length], ["PENDING", "PAID", [], 0]);
  await refund();
  assert.deepEqual([money.refunds.map((r) => r.amount), money.refunded()], [[3000, 12000], 15000]);
});

/* ---------- transfer vs. rambursare ---------- */

const transfer = (extra = {}) =>
  finance.createOrderTransfer({
    prisma: db, stripe: money.stripe, order: db._.order, vendorId: "a", chargeId: "ch_1", idempotencyKey: "order-transfer-o1-a-pi",
    params: { amount: 14500, currency: "ron", destination: "acct_a", source_transaction: "ch_1", transfer_group: "order_o1", metadata: { orderId: ORDER, vendorId: "a" } },
    ...extra,
  });

test("comandă în rambursare, rambursată sau anulată: niciun transfer nou către vânzător", async () => {
  seed({ ledger: false });
  await refund();
  await assert.rejects(transfer(), { code: "refund_exists" });
  seed({ ledger: false, orderStatus: "CANCELLED" });
  await assert.rejects(transfer(), { code: "order_cancelled" });
  assert.equal(money.calls.transfers, 0);
});

test("transfer cu rezultat necunoscut: rambursarea așteaptă, apoi află adevărul din Stripe", async () => {
  for (const executed of [true, false]) {
    seed({ ledger: false });
    money.fail.transfer = executed ? "timeout_after" : "timeout";
    await assert.rejects(transfer());
    assert.equal(rows.orderTransfer[0].status, "UNKNOWN");
    assert.equal((await refund()).body.error, "transfer_in_progress");
    assert.equal(money.refunded(), 0);

    age(rows.orderTransfer[0]);
    assert.equal((await refund()).status, 200);
    assert.deepEqual([rows.orderTransfer[0].status, money.refunded()], [executed ? "CREATED" : "FAILED", 15000]);
    if (executed) assert.equal(money.transfers[0].amount_reversed, 14500);
  }
});

test("reluarea plății: transferul existent în Stripe e preluat, cel vechi nu se reia automat", async () => {
  seed({ ledger: false, transfers: { a: 14500 } });
  const charge = money.charge;
  assert.equal((await transfer({ charge })).id, "tr_a");
  assert.deepEqual([money.calls.transfers, rows.orderTransfer[0].status], [0, "CREATED"]);

  seed({ ledger: false });
  db._.order.paidAt = new Date(Date.now() - 10 * 86400000);
  await assert.rejects(transfer({ charge }), { code: "historical_payment_needs_reconciliation" });
  assert.equal(money.calls.transfers, 0);
});

test("transfer refuzat de Stripe (fără sold): reluarea nu primește refuzul memorat; după timeout cheia rămâne aceeași", async () => {
  seed({ ledger: false });
  const key = () => rows.orderTransfer[0].idempotencyKey;
  money.fail.transfer = "insufficient";
  await assert.rejects(transfer(), /Insufficient/);
  assert.equal(rows.orderTransfer[0].status, "FAILED");
  const refused = key();
  money.fail.transfer = "timeout_after";
  await assert.rejects(transfer());
  assert.deepEqual([rows.orderTransfer[0].status, key() === refused], ["UNKNOWN", false]);
  const unknown = key();
  await transfer();
  assert.deepEqual([rows.orderTransfer[0].status, key(), money.transfers.length], ["CREATED", unknown, 1]);
});

test("plată pe comandă anulată, cu transfer existent doar în Stripe: nu se rambursează din banii Artfest", async () => {
  seed({ ledger: false, transfers: { a: 14500 }, orderStatus: "CANCELLED" });
  await assert.rejects(
    guards.refundBlockedOrderPayment({ order: db._.order, paymentIntent: { id: "pi" }, chargeId: "ch_1", reason: "order_cancelled", prisma: db, stripe: money.stripe }),
    /existing_transfers/
  );
  assert.equal(money.refunded(), 0);
});

test("plată ajunsă după anulare: emailul spune starea reală a rambursării", async () => {
  seed({ ledger: false, orderStatus: "CANCELLED" });
  money.fail.refund = "pending";
  await guards.refundBlockedOrderPayment({ order: db._.order, paymentIntent: { id: "pi" }, chargeId: "ch_1", reason: "order_cancelled", prisma: db, stripe: money.stripe });
  assert.deepEqual(sent(), ["pending"]);
  assert.match(db._.order.adminNotes, /rambursare automată în așteptare/);
  money.refunds[0].status = "succeeded";
  await event();
  assert.deepEqual([sent(), notices.filter((n) => n.id === "a").length], [["pending", "succeeded"], 0]);
});

/* ---------- retur parțial ---------- */

test("retur parțial: doar produsul returnat; comanda și stocul neatinse; întrerupt, se reia fără dublare", async () => {
  seed({ transfers: { a: 14500 }, status: "DELIVERED" });
  db._.entries[0].meta = { gross: 150 };
  returnPlan = {
    shipment: { vendorId: "a", items: [{ id: "i1", qty: 1, price: 50 }, { id: "i2", qty: 1, price: 100 }] },
    sale: db._.entries[0], done: [], pending: [{ id: "ret1", items: [{ shipmentItemId: "i1", qty: 1 }] }],
  };
  const partial = async () => refunds.refundCardReturns({ order: await db.order.findUnique(), shipmentId: "s_a", prisma: db, stripe: money.stripe });

  money.fail.refund = "timeout_after";
  assert.equal((await partial()).body.error, "refund_outcome_unknown");
  const { status, body } = await partial();
  assert.deepEqual([status, body.refundedAmount, money.refunds.length, money.refunds[0].amount], [200, 50, 1, 5000]);
  assert.deepEqual(money.transfers[0].reversals.map((r) => r.amount), [4833]);
  assert.deepEqual([shipment("a").status, db._.order.status, restocked, rows.orderRefund.length, op().scope, op().status], ["DELIVERED", "PAID", [], 1, "PARTIAL", "SUCCEEDED"]);

  // apoi integral: doar restul, pentru client și pentru vânzător
  assert.equal((await refund()).status, 200);
  assert.deepEqual([money.refunded(), money.transfers[0].amount_reversed], [15000, 14500]);
});

/* ---------- Admin ---------- */

test("situația plății în Admin: sumele din Stripe, motivul exact al blocajului, storno doar ca avertizare", async () => {
  const load = () => view.loadOrderFinance({ prisma: db, stripe: money.stripe, orderId: ORDER });
  seed({ transfers: { a: 14500 } });
  let f = await load();
  assert.deepEqual([f.paidCents, f.transferredCents, f.recoveredCents, f.refundedCents, f.remainingCents, f.canRefund], [15000, 14500, 0, 0, 15000, true]);
  assert.deepEqual([f.transfers[0].vendor, f.storno.required], ["Atelier a", false]);

  money.fail.reversal = "insufficient";
  await refund();
  f = await load();
  assert.deepEqual([f.operation.status, f.canRefund, f.refundedCents], ["BLOCKED", true, 0]);
  assert.match(f.operation.reason, /fonduri suficiente/);

  await refund();
  db._.invoices = [{ series: "AF", number: "12", totalGross: 150 }];
  f = await load();
  assert.deepEqual([f.recoveredCents, f.refundedCents, f.remainingCents, f.finished, f.canRefund], [14500, 15000, 0, true, false]);
  assert.deepEqual(f.storno, { required: true, invoices: ["AF 12"] });

  seed({ ledger: false });
  money.addTransfer("x", 100, { metadata: {}, transfer_group: null, source_transaction: null, destination: "acct_unknown" });
  f = await load();
  assert.deepEqual([f.transferredCents, f.canRefund], [null, false], "necunoscut, nu zero");
  assert.match(f.blockReason, /nu pot fi atribuite/);
  money.fail.read = true;
  f = await load();
  assert.deepEqual([f.available, f.canRefund], [false, false]);
});

test("plăți neprelucrate: vânzător fără Stripe Connect, rambursare blocată, anulată fără rambursare", async () => {
  const issues = async () => (await view.listOrderFinanceIssues({ prisma: { ...db, orderRefund: { findMany: async () => rows.orderRefund.map((r) => ({ ...r, order: db._.order })) } } })).issues;
  seed({ ledger: false });
  db._.events = [{ error: "vendor_stripe_not_active:a", payload: { metadata: { orderId: ORDER } } }];
  let [issue] = await issues();
  assert.deepEqual([issue.kind, issue.vendors], ["TRANSFER_MISSING", [{ name: "Atelier a", stripeReady: false }]]);
  assert.match(issue.reason, /Stripe Connect activ/);

  db._.order.status = "CANCELLED";
  assert.equal((await issues())[0].kind, "CANCELLED_NOT_REFUNDED");
  await refund();
  assert.deepEqual(await issues(), []);

  seed({ transfers: { a: 14500 } });
  assert.deepEqual(await issues(), []);
  money.fail.reversal = "insufficient";
  await refund();
  [issue] = await issues();
  assert.equal(issue.kind, "REFUND_BLOCKED");
});
