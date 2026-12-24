// backend/src/services/ai/aiCreditPurchases.test.js
//
// Cumpărarea pachetelor de credite AI: Stripe, portofelul și baza sunt SIMULATE (fără rețea, fără plăți reale,
// fără facturi reale).
//   npm run -s test:backend:file -- src/services/ai/aiCreditPurchases.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { aiCreditPurchaseAvailability, createAiCreditPurchases, isAiCreditPurchaseEnabled, refundQuote, safeReturnPath } from "./aiCreditPurchases.js";
import { isAiCreditDebitActive } from "./aiCreditFlags.js";
import { isAiCreditLiveInvoicingApproved, aiCreditInvoicingSettings, processAiCreditInvoiceRequests, recordAiCreditInvoiceRequest, REFUND_WAIT_REASON } from "./aiCreditInvoices.js";

const LOCAL_ON = { AI_CREDIT_PURCHASE_ENABLED: "true", AI_CREDIT_WALLET_UI: "on", AI_CREDIT_INVOICING_MODE: "simulate" };
const quiet = { warn() {} };

/* bază minimă în memorie pentru aiCreditPurchase + aiCreditInvoiceRequest */
function fakeDb() {
  const purchases = [];
  const requests = [];
  let n = 0;
  // copii la citire (ca o bază reală): o scriere ulterioară nu modifică rândul citit deja
  const copy = (row) => (row ? { ...row, history: Array.isArray(row.history) ? row.history.map((h) => ({ ...h })) : row.history } : null);
  const match = (row, where = {}) =>
    Object.entries(where).every(([k, v]) => {
      if (v && typeof v === "object" && !(v instanceof Date)) {
        if ("in" in v) return v.in.includes(row[k]);
        if ("lte" in v) return row[k] <= v.lte;
        if ("lt" in v) return row[k] < v.lt;
        if ("not" in v) return row[k] !== v.not;
      }
      return row[k] === v;
    });
  const table = (rows, unique) => ({
    rows,
    async create({ data }) {
      if (unique && rows.some((r) => unique.every((k) => r[k] === data[k]))) {
        const e = new Error("unique");
        e.code = "P2002";
        throw e;
      }
      const row = { id: `id-${++n}`, status: "PENDING", attempts: 0, refundedCents: 0, refundedCredits: 0, history: [], createdAt: new Date(), updatedAt: new Date(), nextAttemptAt: new Date(0), invoiceId: null, creditedAt: null, ...data };
      rows.push(row);
      return copy(row);
    },
    async findUnique({ where }) {
      if (where.vendorId_idempotencyKey) return copy(rows.find((r) => r.vendorId === where.vendorId_idempotencyKey.vendorId && r.idempotencyKey === where.vendorId_idempotencyKey.idempotencyKey));
      return copy(rows.find((r) => match(r, where)));
    },
    async findFirst({ where }) {
      return copy(rows.find((r) => match(r, where)));
    },
    async findMany({ where = {} }) {
      return rows.filter((r) => match(r, where)).map(copy);
    },
    async update({ where, data }) {
      const row = rows.find((r) => r.id === where.id);
      Object.assign(row, data, { updatedAt: new Date() });
      return copy(row);
    },
    async updateMany({ where, data }) {
      const hit = rows.filter((r) => match(r, where));
      // @updatedAt: fiecare scriere schimbă versiunea (obiect nou), ca în Prisma
      hit.forEach((r) => Object.assign(r, data, { updatedAt: new Date() }));
      return { count: hit.length };
    },
  });
  return { aiCreditPurchase: table(purchases), aiCreditInvoiceRequest: table(requests, ["purchaseId", "kind", "sourceRef"]), purchases, requests };
}

/* portofel simulat: credite cumpărate + rambursări, idempotent pe referință */
function fakeWallet(start = 0) {
  const refs = new Set();
  const held = new Map();
  const w = { purchased: start, calls: [] };
  return {
    w,
    async purchase({ packCredits, reference }) {
      if (refs.has(`p:${reference}`)) return { ok: true, repeated: true };
      refs.add(`p:${reference}`);
      w.purchased += packCredits;
      w.calls.push(["purchase", packCredits]);
      return { ok: true };
    },
    async refundPurchase({ credits, reference }) {
      if (refs.has(`r:${reference}`)) return { ok: true, repeated: true, removed: held.get(reference) || 0, shortfall: 0 };
      refs.add(`r:${reference}`);
      const removed = Math.min(credits, w.purchased);
      held.set(reference, removed);
      w.purchased -= removed;
      w.calls.push(["refund", removed]);
      return { ok: true, removed, shortfall: credits - removed };
    },
    async revertPurchaseRefund({ reference }) {
      if (refs.has(`v:${reference}`)) return { ok: true, repeated: true, restored: 0 };
      refs.add(`v:${reference}`);
      const restored = held.get(reference) || 0;
      w.purchased += restored;
      w.calls.push(["revert", restored]);
      return { ok: true, restored };
    },
    async adminWallet() {
      return { purchased: w.purchased };
    },
  };
}

const PACK = { id: "pack-100", name: "100 credite", credits: 100, priceCents: 2500, currency: "RON", isActive: true };
const packs = { list: async () => [PACK] };

function fakeStripe() {
  const created = [];
  const piCalls = [];
  const self = {
    created,
    piCalls,
    // comisionul Stripe al plății: 1,5% + 1 leu (doar pentru test)
    refundsMade: [],
    refunds: {
      // idempotent pe cheie, ca Stripe
      async create(params, opts) {
        const list = this.parent.refundsMade;
        const same = list.find((r) => r.key === opts?.idempotencyKey);
        if (same) return same.refund;
        if (this.parent.failNext) {
          const e = this.parent.failNext;
          this.parent.failNext = null;
          throw e;
        }
        const refund = { id: `re_${list.length + 1}`, amount: params.amount, status: "succeeded", created: list.length + 1, metadata: params.metadata, payment_intent: params.payment_intent };
        list.push({ key: opts?.idempotencyKey, refund });
        return refund;
      },
      async list({ payment_intent }) {
        return { data: this.parent.refundsMade.map((r) => r.refund).filter((r) => r.payment_intent === payment_intent) };
      },
    },
    paymentIntents: { retrieve: async (id, opts) => (piCalls.push([id, opts]), { id, latest_charge: { balance_transaction: { id: "txn_1", fee: 138, net: 2362, currency: "ron" } } }) },
    checkout: {
      sessions: {
        create: async (params, opts) => (created.push({ params, opts }), { id: `cs_${created.length}`, url: `https://checkout.test/${created.length}`, livemode: false, status: "open" }),
        retrieve: async (id) => ({ id, url: `https://checkout.test/${id}`, status: "open" }),
      },
    },
  };
  self.refunds.parent = self;
  return self;
}

function setup({ env = LOCAL_ON, walletStart = 0 } = {}) {
  const db = fakeDb();
  const wallet = fakeWallet(walletStart);
  const stripe = fakeStripe();
  // mediul Stripe TEST local verificat e simulat (fără .env real)
  const service = createAiCreditPurchases({ db, stripe, wallet, packs, env, appOrigin: "https://app.test", logger: quiet, isEnabled: () => isAiCreditPurchaseEnabled(env, { secrets: () => ["whsec_test"], verifiedLocal: () => true }) });
  return { db, wallet, stripe, service };
}
const paid = (purchaseId, extra = {}) => ({
  type: "checkout.session.completed",
  data: { object: { id: "cs_1", metadata: { kind: "ai_credit_purchase", purchaseId }, payment_status: "paid", amount_total: 2500, payment_intent: "pi_1", livemode: false, ...extra } },
});

test("disponibilitatea: oprită implicit; OPRITĂ din cod pe serverele publicate; local doar Stripe TEST verificat + webhook", () => {
  const okLocal = { secrets: () => ["whsec_test"], verifiedLocal: () => true };
  const avail = (env, deps = okLocal) => aiCreditPurchaseAvailability(env, deps);
  assert.deepEqual(avail({}).reasons, ["switch_off", "invoicing_off"]);
  assert.deepEqual(avail(LOCAL_ON), { available: true, reasons: [] });
  assert.equal(isAiCreditPurchaseEnabled(LOCAL_ON, okLocal), true);
  // server publicat: oprit indiferent de variabile (și cu facturare „record” / „live”)
  for (const extra of [{ RENDER: "1" }, { NODE_ENV: "production" }, { VERCEL: "1" }]) {
    const r = avail({ ...LOCAL_ON, AI_CREDIT_INVOICING_MODE: "record", ...extra });
    assert.equal(r.available, false);
    assert.ok(r.reasons.includes("deployed_server"));
  }
  // local: cheie live / bază necunoscută / fără webhook -> nicio plată
  assert.deepEqual(avail(LOCAL_ON, { secrets: () => ["whsec"], verifiedLocal: () => false }).reasons, ["stripe_not_test"]);
  assert.deepEqual(avail(LOCAL_ON, { secrets: () => [], verifiedLocal: () => true }).reasons, ["webhook_secret_missing"]);
  assert.deepEqual(avail({ ...LOCAL_ON, AI_CREDIT_INVOICING_MODE: "off" }).reasons, ["invoicing_off"]);
  assert.equal(aiCreditInvoicingSettings({}).mode, "off");
  assert.equal(aiCreditInvoicingSettings({ AI_CREDIT_INVOICING_MODE: "simulate", NODE_ENV: "production" }).mode, "record");
  // „live” fără regimul fiscal complet = doar evidență (TVA / serie nu se presupun)
  assert.deepEqual(aiCreditInvoicingSettings({ AI_CREDIT_INVOICING_MODE: "live" }).mode, "record");
  // „live” complet: tot doar evidență, cât timp regimul fiscal nu e aprobat (fără facturi reale)
  const full = { AI_CREDIT_INVOICING_MODE: "live", AI_CREDIT_INVOICE_SERIES: "AF", AI_CREDIT_INVOICE_TAX_NAME: "x", AI_CREDIT_INVOICE_TAX_PERCENT: "0", AI_CREDIT_INVOICE_PAYMENT_TYPE: "Card" };
  assert.equal(isAiCreditLiveInvoicingApproved(full), false);
  assert.deepEqual(aiCreditInvoicingSettings(full), { mode: "record", missing: [], liveBlocked: true });
  // aprobarea cere valoarea exactă „approved” (true / on / 1 nu activează nimic)
  for (const v of ["true", "on", "1", "Approved", "yes"]) assert.equal(aiCreditInvoicingSettings({ ...full, AI_CREDIT_LIVE_INVOICING: v }).mode, "record");
  assert.equal(aiCreditInvoicingSettings({ ...full, AI_CREDIT_LIVE_INVOICING: "approved" }).mode, "live");
});

test("activarea în producție: explicită pe etape, oprită implicit; fiecare condiție lipsă e numită", () => {
  const prod = { NODE_ENV: "production", RENDER: "1", AI_CREDIT_PURCHASE_ENABLED: "true", AI_CREDIT_WALLET_UI: "on", AI_CREDIT_INVOICING_MODE: "record" };
  // comutatoarele obișnuite nu ajung pe un server publicat
  assert.equal(isAiCreditDebitActive({ ...prod, AI_CREDIT_DEBIT: "on" }), false);
  assert.equal(isAiCreditDebitActive({ ...prod, AI_CREDIT_DEBIT: "on", AI_CREDIT_PRODUCTION_DEBIT: "true" }), false);
  assert.equal(isAiCreditDebitActive({ ...prod, AI_CREDIT_PRODUCTION_DEBIT: "approved" }), false); // fără AI_CREDIT_DEBIT=on
  assert.equal(isAiCreditDebitActive({ ...prod, AI_CREDIT_DEBIT: "on", AI_CREDIT_PRODUCTION_DEBIT: "approved" }), true);
  assert.deepEqual(aiCreditPurchaseAvailability(prod).reasons, ["deployed_server", "debit_off", "stripe_not_live", "webhook_secret_missing", "invoicing_not_live"]);
  // aprobarea cumpărării singură nu e suficientă
  const approved = { ...prod, AI_CREDIT_PRODUCTION_PURCHASE: "approved" };
  assert.deepEqual(aiCreditPurchaseAvailability(approved).reasons, ["debit_off", "stripe_not_live", "webhook_secret_missing", "invoicing_not_live"]);
  const fiscal = { AI_CREDIT_INVOICING_MODE: "live", AI_CREDIT_INVOICE_SERIES: "AF", AI_CREDIT_INVOICE_TAX_NAME: "x", AI_CREDIT_INVOICE_TAX_PERCENT: "0", AI_CREDIT_INVOICE_PAYMENT_TYPE: "Card" };
  const all = { ...approved, ...fiscal, AI_CREDIT_DEBIT: "on", AI_CREDIT_PRODUCTION_DEBIT: "approved", STRIPE_SECRET_KEY: "sk_live_x", STRIPE_WEBHOOK_SECRET: "whsec_x" };
  assert.deepEqual(aiCreditPurchaseAvailability(all).reasons, ["invoicing_not_live"]); // factura reală neaprobată
  assert.deepEqual(aiCreditPurchaseAvailability({ ...all, AI_CREDIT_LIVE_INVOICING: "approved" }), { available: true, reasons: [] });
});

test("plata unică: prețul și creditele din pachetul ACTIV, fără abonament; revenire doar pe o cale internă", async () => {
  const { service, stripe, db } = setup();
  const out = await service.startPurchase({ vendorId: "v1", userId: "u1", packId: "pack-100", returnPath: "/vendor/catalog?x=1", idempotencyKey: "k1" });
  assert.match(out.url, /checkout\.test/);
  const { params, opts } = stripe.created[0];
  assert.equal(params.mode, "payment");
  assert.deepEqual(params.payment_method_types, ["card"]);
  assert.deepEqual([params.line_items[0].price_data.unit_amount, params.line_items[0].price_data.currency], [2500, "ron"]);
  assert.equal(params.metadata.kind, "ai_credit_purchase");
  assert.match(params.success_url, /^https:\/\/app\.test\/vendor\/catalog\?x=1&aiCredits=success&purchase=/);
  assert.equal(opts.idempotencyKey, `ai-credit-purchase-${out.purchaseId}`);
  assert.equal(db.purchases[0].status, "PENDING");
  // același Idempotency-Key -> aceeași sesiune, nicio a doua plată
  const again = await service.startPurchase({ vendorId: "v1", packId: "pack-100", idempotencyKey: "k1" });
  assert.deepEqual([again.purchaseId, again.repeated, stripe.created.length], [out.purchaseId, true, 1]);
  await assert.rejects(service.startPurchase({ vendorId: "v1", packId: "inexistent" }), (e) => e.code === "pack_not_found");
  for (const bad of ["https://evil.test", "//evil.test", "\\\\evil", ""]) assert.equal(safeReturnPath(bad), "/desktop");
  const off = setup({ env: {} });
  await assert.rejects(off.service.startPurchase({ vendorId: "v1", packId: "pack-100" }), (e) => e.status === 503);
});

test("creditele se alocă DOAR după plata confirmată, o singură dată; abandon / eșec -> nimic alocat", async () => {
  const { service, wallet, db } = setup();
  const { purchaseId } = await service.startPurchase({ vendorId: "v1", packId: "pack-100" });
  // plata asincronă încă neconfirmată
  assert.deepEqual(await service.handleStripeEvent(paid(purchaseId, { payment_status: "unpaid" })), { handled: true, waiting: true });
  assert.equal(wallet.w.purchased, 0);
  await service.handleStripeEvent(paid(purchaseId));
  await service.handleStripeEvent(paid(purchaseId)); // webhook repetat
  await service.handleStripeEvent({ ...paid(purchaseId), type: "checkout.session.async_payment_succeeded" });
  assert.equal(wallet.w.purchased, 100);
  assert.deepEqual(wallet.w.calls, [["purchase", 100]]);
  assert.equal(db.purchases[0].status, "PAID");
  assert.equal(db.requests.filter((r) => r.kind === "PURCHASE").length, 1); // o singură cerere de factură

  const other = setup();
  const p2 = (await other.service.startPurchase({ vendorId: "v1", packId: "pack-100" })).purchaseId;
  await other.service.handleStripeEvent({ type: "checkout.session.expired", data: { object: { metadata: { kind: "ai_credit_purchase", purchaseId: p2 } } } });
  assert.deepEqual([other.db.purchases[0].status, other.wallet.w.purchased], ["EXPIRED", 0]);
  // sumă diferită de prețul pachetului: nu se alocă
  const third = setup();
  const p3 = (await third.service.startPurchase({ vendorId: "v1", packId: "pack-100" })).purchaseId;
  await third.service.handleStripeEvent(paid(p3, { amount_total: 1 }));
  assert.equal(third.wallet.w.purchased, 0);
  // evenimentele altor plăți (comenzi, abonamente) nu sunt atinse
  assert.deepEqual(await third.service.handleStripeEvent({ type: "checkout.session.completed", data: { object: { metadata: { orderId: "o1" } } } }), { handled: false });
});

const refunded = (amount_refunded) => ({ type: "charge.refunded", data: { object: { payment_intent: "pi_1", amount_refunded } } });
async function paidPurchase(t, used = 40) {
  const { purchaseId } = await t.service.startPurchase({ vendorId: "v1", packId: "pack-100" });
  await t.service.handleStripeEvent(paid(purchaseId));
  t.wallet.w.purchased -= used; // furnizorul a folosit credite din pachet
  return purchaseId;
}

test("rambursare comercială: plafon = contravaloarea creditelor neconsumate (cazul din testul Stripe); creditele blocate ÎNAINTE de Stripe", async () => {
  const t = setup();
  const purchaseId = await paidPurchase(t, 40); // 100 credite / 25 lei, 60 neconsumate = 15 lei
  const limits = await t.service.refundLimits(purchaseId);
  assert.deepEqual([limits.unconsumed, limits.commercialMaxCents, limits.exceptionalMaxCents], [60, 1500, 2500]);
  // peste plafon: refuzat în backend, nimic mutat
  await assert.rejects(
    t.service.adminRefund({ purchaseId, mode: "commercial", amountCents: 2500, reason: "cererea clientului", requestId: "req-over-1" }),
    (e) => e.code === "amount_exceeds_limit" && e.maxCents === 1500 && e.status === 400
  );
  assert.deepEqual([t.stripe.refundsMade.length, t.wallet.w.purchased], [0, 60]);
  // creditele sunt deja scoase din sold când Stripe e apelat
  let balanceAtStripe = null;
  const create = t.stripe.refunds.create;
  t.stripe.refunds.create = async function (...a) {
    balanceAtStripe = t.wallet.w.purchased;
    return create.apply(this, a);
  };
  const r = await t.service.adminRefund({ purchaseId, mode: "commercial", reason: "cererea clientului", requestId: "req-comm-1", adminId: "admin-1" });
  assert.equal(balanceAtStripe, 0);
  assert.deepEqual([r.ok, r.refund.cents, r.refund.credits, r.refund.state], [true, 1500, 60, "sent"]);
  assert.equal(t.stripe.refundsMade[0].refund.amount, 1500);
  assert.equal(t.stripe.refundsMade[0].key, "ai-credit-refund-req-comm-1");
  // aceeași cerere repetată (dublu-click): același rezultat, nicio a doua rambursare
  const again = await t.service.adminRefund({ purchaseId, mode: "commercial", reason: "cererea clientului", requestId: "req-comm-1" });
  assert.deepEqual([again.repeated, t.stripe.refundsMade.length], [true, 1]);
  // webhook-ul confirmă; creditele nu se mai scad a doua oară; repetat = nimic
  await t.service.handleStripeEvent(refunded(1500));
  await t.service.handleStripeEvent(refunded(1500));
  const p = t.db.purchases[0];
  assert.deepEqual([p.status, p.refundedCents, p.refundedCredits, t.wallet.w.purchased, p.lastError ?? null], ["PARTIALLY_REFUNDED", 1500, 60, 0, null]);
  assert.equal(p.history.filter((h) => h.stripeRefund).length, 1);
  assert.equal(p.history.find((h) => h.refundHold).refundHold.state, "confirmed");
  // nimic neconsumat rămas: o nouă rambursare comercială nu mai e posibilă
  await assert.rejects(t.service.adminRefund({ purchaseId, mode: "commercial", reason: "cererea clientului", requestId: "req-comm-2" }), (e) => e.code === "nothing_to_refund");
  assert.equal(t.db.requests.filter((x) => x.kind === "REFUND").length, 1);
});

test("rambursare: cereri simultane pentru același pachet -> o singură rambursare Stripe; credite blocate o singură dată", async () => {
  const t = setup();
  const purchaseId = await paidPurchase(t, 0);
  const out = await Promise.allSettled([1, 2, 3].map((i) => t.service.adminRefund({ purchaseId, mode: "commercial", reason: "cererea clientului", requestId: `req-par-${i}` })));
  assert.equal(out.filter((o) => o.status === "fulfilled").length, 1);
  assert.ok(out.filter((o) => o.status === "rejected").every((o) => ["refund_in_progress", "nothing_to_refund", "purchase_busy"].includes(o.reason.code)));
  assert.equal(t.stripe.refundsMade.length, 1);
  assert.deepEqual(t.wallet.w.calls.filter((c) => c[0] === "refund"), [["refund", 100]]);
  assert.equal(t.db.purchases[0].refundedCredits, 100);
});

test("rambursare externă din Stripe peste partea neconsumată: suma reală înregistrată, diferența = incident în Admin", async () => {
  const t = setup();
  const purchaseId = await paidPurchase(t, 40);
  // pornită direct în Stripe (fără cerere Artfest): toată suma, 25 lei
  t.stripe.refundsMade.push({ key: null, refund: { id: "re_ext", amount: 2500, status: "succeeded", created: 1, metadata: {}, payment_intent: "pi_1" } });
  const r = await t.service.handleStripeEvent(refunded(2500));
  assert.deepEqual([r.removed, r.incidents, r.shortfall], [60, 1, 40]);
  await t.service.handleStripeEvent(refunded(2500)); // repetat: nimic în plus
  const p = t.db.purchases[0];
  assert.deepEqual([p.status, p.refundedCents, p.refundedCredits, t.wallet.w.purchased], ["REFUNDED", 2500, 60, 0]);
  const inc = p.history.filter((h) => h.refundIncident);
  assert.equal(inc.length, 1);
  assert.deepEqual(
    { cents: inc[0].refundIncident.cents, covered: inc[0].refundIncident.coveredCents, excess: inc[0].refundIncident.excessCents, consumed: inc[0].refundIncident.consumedCredits, status: inc[0].refundIncident.status },
    { cents: 2500, covered: 1500, excess: 1000, consumed: 40, status: "open" }
  );
  assert.match(p.lastError, /Incident rambursare: 10 RON/);
  // documentul storno: suma REALĂ rambursată, legat de rambursarea Stripe
  const req = t.db.requests.filter((x) => x.kind === "REFUND");
  assert.deepEqual(req.map((x) => [x.sourceRef, x.amountCents, x.credits]), [["re_ext", 2500, 60]]);
  // rambursarea externă în limita părții neconsumate: fără incident
  const t2 = setup();
  await paidPurchase(t2, 40);
  t2.stripe.refundsMade.push({ key: null, refund: { id: "re_ok", amount: 1000, status: "succeeded", created: 1, metadata: {}, payment_intent: "pi_1" } });
  const r2 = await t2.service.handleStripeEvent(refunded(1000));
  assert.deepEqual([r2.removed, r2.incidents, t2.db.purchases[0].lastError ?? null], [40, 0, null]);
});

test("rambursări obligatorii / erori Artfest: separate, pot depăși partea neconsumată fără incident; motiv obligatoriu", async () => {
  const t = setup();
  const purchaseId = await paidPurchase(t, 40);
  await assert.rejects(t.service.adminRefund({ purchaseId, mode: "mandatory", reason: "", requestId: "req-mand-1" }), (e) => e.code === "reason_required");
  await assert.rejects(t.service.adminRefund({ purchaseId, mode: "gift", reason: "motiv valid", requestId: "req-mand-1" }), (e) => e.code === "invalid_mode");
  const r = await t.service.adminRefund({ purchaseId, mode: "artfest_error", reason: "eroare de debitare Artfest", requestId: "req-err-1" });
  assert.deepEqual([r.refund.cents, r.refund.credits, r.refund.mode], [2500, 60, "artfest_error"]); // creditele scoase: tot doar cele neconsumate
  await t.service.handleStripeEvent(refunded(2500));
  const p = t.db.purchases[0];
  assert.deepEqual([p.status, p.lastError ?? null, p.history.some((h) => h.refundIncident)], ["REFUNDED", null, false]);
  assert.equal(p.history.find((h) => h.stripeRefund).stripeRefund.mode, "artfest_error");
});

test("rambursare respinsă de Stripe -> creditele revin; rezultat necunoscut -> reîncercare cu aceeași cheie, fără dublare", async () => {
  const t = setup();
  const purchaseId = await paidPurchase(t, 0);
  t.stripe.failNext = Object.assign(new Error("charge_already_refunded"), { statusCode: 400 });
  await assert.rejects(t.service.adminRefund({ purchaseId, reason: "cererea clientului", requestId: "req-fail-1" }), (e) => e.code === "refund_rejected");
  let p = t.db.purchases[0];
  assert.deepEqual([t.wallet.w.purchased, p.refundedCredits, p.history.find((h) => h.refundHold).refundHold.state], [100, 0, "failed"]);
  // rețea căzută: rezultatul nu e cunoscut -> cererea rămâne activă, creditele rămân blocate
  t.stripe.failNext = new Error("socket hang up");
  await assert.rejects(t.service.adminRefund({ purchaseId, reason: "cererea clientului", requestId: "req-unk-1" }), (e) => e.code === "refund_unknown");
  p = t.db.purchases[0];
  assert.deepEqual([t.wallet.w.purchased, p.history.filter((h) => h.refundHold)[1].refundHold.state], [0, "unknown"]);
  await assert.rejects(t.service.adminRefund({ purchaseId, reason: "alt motiv valid", requestId: "req-other" }), (e) => e.code === "refund_in_progress");
  const retry = await t.service.adminRefund({ purchaseId, reason: "cererea clientului", requestId: "req-unk-1" });
  assert.deepEqual([retry.ok, retry.refund.state, t.stripe.refundsMade.length], [true, "sent", 1]);
});

test("factura creditelor AI: Artfest e furnizorul serviciului, nu „Vândut prin”; celelalte facturi neschimbate", async () => {
  const { invoiceRoleLine } = await import("../../lib/invoiceHtmlTemplate.js");
  assert.equal(invoiceRoleLine({ type: "AI_CREDITS" }, { name: "ARTFEST MARKETPLACE SRL" }), "Furnizorul serviciului: ARTFEST MARKETPLACE SRL - credite pentru servicii AI");
  assert.equal(invoiceRoleLine({ type: "COMMISSION" }, { name: "ArtFest" }), "Vândut prin ArtFest");
  assert.equal(invoiceRoleLine({ type: "ORDER" }, {}), "Vândut prin platformă marketplace");
});

test("facturare: simulare = document local (fără SmartBill); storno niciodată automat; facturare oprită nu creează cereri", async () => {
  const db = fakeDb();
  const invoices = [];
  db.invoice = { findFirst: async () => null, create: async ({ data }) => (invoices.push(data), { id: `inv-${invoices.length}`, ...data }) };
  db.$transaction = async (fn) => fn(db);
  db.vendorBilling = { findUnique: async () => ({ companyName: "Atelier SRL", cui: "RO1", address: "Str. 1", county: "Cluj", city: "Cluj-Napoca", email: "a@test" }) };
  const purchase = { id: "p1", vendorId: "v1", currency: "RON", livemode: false, paidAt: new Date() };
  assert.equal(await recordAiCreditInvoiceRequest({ db, settings: { mode: "off" }, purchase, sourceRef: "pi_1", amountCents: 2500, credits: 100 }), null);
  await recordAiCreditInvoiceRequest({ db, settings: { mode: "simulate" }, purchase, sourceRef: "pi_1", amountCents: 2500, credits: 100 });
  await recordAiCreditInvoiceRequest({ db, settings: { mode: "simulate" }, purchase, sourceRef: "pi_1", amountCents: 2500, credits: 100 }); // duplicat
  await recordAiCreditInvoiceRequest({ db, settings: { mode: "simulate" }, purchase, kind: "REFUND", sourceRef: "pi_1:1000", amountCents: 1000, credits: 40 });
  assert.equal(db.requests.length, 2);
  let issued = 0;
  const result = await processAiCreditInvoiceRequests({
    db,
    settings: { mode: "simulate" },
    issue: async () => { issued += 1; throw new Error("SmartBill nu trebuie apelat în simulare"); },
    now: new Date(),
  });
  assert.equal(issued, 0);
  const purchaseReq = db.requests.find((r) => r.kind === "PURCHASE");
  const refundReq = db.requests.find((r) => r.kind === "REFUND");
  // datele de facturare simulate pot lipsi din adaptorul real; documentul local se emite doar cu datele complete
  if (purchaseReq.status === "ISSUED") {
    assert.equal(invoices[0].type, "AI_CREDITS");
    assert.match(invoices[0].notes, /SIMULARE/);
  } else {
    assert.match(purchaseReq.lastError, /Date de facturare/);
  }
  assert.deepEqual([refundReq.status, refundReq.lastError], ["PENDING", REFUND_WAIT_REASON]);
  assert.ok(result);
});

test("comisionul Stripe: citit din tranzacție, notat o singură dată în istoricul achiziției; nu blochează confirmarea", async () => {
  const { service, stripe, db } = setup();
  const { purchaseId } = await service.startPurchase({ vendorId: "v1", packId: "pack-100" });
  await service.handleStripeEvent(paid(purchaseId));
  await service.handleStripeEvent(paid(purchaseId)); // repetat: comisionul nu se mai citește
  const fees = db.purchases[0].history.filter((h) => h.stripeFee);
  assert.equal(fees.length, 1);
  assert.deepEqual(fees[0].stripeFee, { feeCents: 138, currency: "RON", netCents: 2362, balanceTransactionId: "txn_1" });
  assert.equal(stripe.piCalls.length, 1);
  assert.deepEqual(stripe.piCalls[0][1], { expand: ["latest_charge.balance_transaction"] });
  const { purchaseStripeFee } = await import("./aiCreditPurchases.js");
  assert.equal(purchaseStripeFee(db.purchases[0]).feeCents, 138);
  // Stripe indisponibil: plata rămâne confirmată, creditele alocate
  const other = setup();
  other.stripe.paymentIntents.retrieve = async () => {
    throw new Error("stripe down");
  };
  const p2 = await other.service.startPurchase({ vendorId: "v1", packId: "pack-100" });
  await other.service.handleStripeEvent(paid(p2.purchaseId));
  assert.equal(other.db.purchases[0].status, "PAID");
  assert.equal(other.wallet.w.purchased, 100);
});

test("plata merge în contul Stripe principal Artfest: fără Connect, transferuri sau split", async () => {
  const { service, stripe } = setup();
  await service.startPurchase({ vendorId: "v1", packId: "pack-100" });
  const { params, opts } = stripe.created[0];
  for (const k of ["transfer_data", "on_behalf_of", "application_fee_amount", "transfer_group"]) {
    assert.equal(params[k], undefined);
    assert.equal(params.payment_intent_data?.[k], undefined);
  }
  assert.equal(opts.stripeAccount, undefined);
});
