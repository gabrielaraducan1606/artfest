// src/services/commissionPolicy.final.test.js
//
// Politica finală de comision "2027-03-final" (decizia comercială din 2026-12-21):
//   Basic: 5% în Artfest Marketplace, 0% la comenzile introduse manual, fără domeniu propriu;
//   Pro și Business: 0% în marketplace, pe domeniul propriu și la comenzile manuale.
// Fără bază de date și fără rețea. Politica 2027-02-channel și comenzile plasate rămân neschimbate.
//
// Rulare: npm run -s test:backend:file -- src/services/commissionPolicy.final.test.js

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://test:test@127.0.0.1:5/blocat";

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHANNEL_COMMISSION_POLICY_VERSION as CHANNEL,
  CHANNEL_PLAN_COMMISSIONS,
  COMMISSION_POLICIES,
  FINAL_COMMISSION_POLICY_VERSION as FINAL,
  channelCommissionBps,
} from "../config/commissionPolicy.js";
import { publicCommissionPolicy, ratesUnderPolicy, resolveCommissionPolicy } from "./commissionPolicy.js";
import { buildCommissionSnapshot } from "./commissionSnapshot.js";
import { getEffectivePlan } from "./effectivePlan.js";
import { PLAN_COMMISSIONS, SUBSCRIPTION_PLAN_DEFINITIONS } from "../config/subscriptionPlans.js";
import { planActivationChange } from "../../scripts/commissionPolicyActivation.mjs";
import { FINAL_COMMISSION_FAQ, channelCommissionSummary, manifestForCommissionPolicy } from "../ai/commissionPolicyKnowledge.js";

const DAY = 86400000;
const NOW = new Date("2027-03-01T10:00:00Z");
const days = (n) => new Date(NOW.getTime() + n * DAY);

const shipment = { id: "sh1", orderId: "o1", vendorId: "v1", serviceId: "s1" };
const line = (extra = {}) => ({ productId: "p1", price: 100, qty: 2, platformDiscountAmount: 0, vendorDiscountAmount: 0, ...extra });

function terms(version, planCode) {
  const policy = { ...COMMISSION_POLICIES[version], version };
  return {
    planId: `plan-${planCode}`,
    planCode,
    planName: planCode,
    vatStatus: null,
    vatRate: 0,
    commissionPolicyVersion: version,
    commissionFlat: policy.flat === true,
    ...ratesUnderPolicy(policy, planCode, PLAN_COMMISSIONS[String(planCode).split("_legacy_")[0]] || PLAN_COMMISSIONS.basic),
  };
}
const snap = (version, plan, salesChannel, items = [line()], extra = {}) =>
  buildCommissionSnapshot({ shipment, items, terms: terms(version, plan), salesChannel, ...extra });

test("procentele pe plan și canal: Basic 5% marketplace, Pro/Business 0% peste tot, manual 0%", () => {
  const expected = {
    basic: { MARKETPLACE: 500, VENDOR_MANUAL: 0 },
    pro: { MARKETPLACE: 0, OWN_STORE: 0, VENDOR_MANUAL: 0 },
    business: { MARKETPLACE: 0, OWN_STORE: 0, VENDOR_MANUAL: 0 },
  };
  for (const [plan, byChannel] of Object.entries(expected)) {
    for (const [channel, bps] of Object.entries(byChannel)) {
      const row = snap(FINAL, plan, channel, [line()], { isManualOrder: channel === "VENDOR_MANUAL" });
      assert.deepEqual([row.commissionBps, row.commissionAmount, row.salesChannel, row.rulesVersion], [bps, bps ? 10 : 0, channel, FINAL], `${plan}/${channel}`);
    }
  }
  // rândurile arhivate de seed rămân Pro / Business; un plan necunoscut = Basic
  assert.equal(channelCommissionBps("pro_legacy_14900", "MARKETPLACE", FINAL), 0);
  assert.equal(channelCommissionBps("business_legacy_29900", "OWN_STORE", FINAL), 0);
  assert.equal(channelCommissionBps("premium", "MARKETPLACE", FINAL), 500);
  // Basic pe domeniul propriu nu e disponibil: protecția tehnică nu e niciodată 0%
  assert.equal(channelCommissionBps("basic", "OWN_STORE", FINAL), 500);
  // canal lipsă / invalid: plasarea e refuzată, ca sub 2027-02-channel
  assert.throws(() => snap(FINAL, "pro", null), /commission_sales_channel_required/);
  assert.throws(() => snap(FINAL, "pro", "own_store"), /commission_sales_channel_invalid/);
});

test("politica 2027-02-channel rămâne neschimbată (procente și comportament)", () => {
  assert.deepEqual({ ...CHANNEL_PLAN_COMMISSIONS.MARKETPLACE }, { basic: 500, pro: 500, business: 500 });
  assert.deepEqual({ ...CHANNEL_PLAN_COMMISSIONS.OWN_STORE }, { basic: 500, pro: 0, business: 0 });
  assert.deepEqual({ ...CHANNEL_PLAN_COMMISSIONS.VENDOR_MANUAL }, { basic: 0, pro: 0, business: 0 });
  assert.equal(COMMISSION_POLICIES[CHANNEL].rates, CHANNEL_PLAN_COMMISSIONS);
  // apelul fără versiune păstrează comportamentul de dinainte (2027-02-channel)
  assert.equal(channelCommissionBps("pro", "MARKETPLACE"), 500);
  assert.equal(snap(CHANNEL, "pro", "MARKETPLACE").commissionAmount, 10);
  assert.equal(snap(CHANNEL, "pro", "MARKETPLACE").rulesVersion, CHANNEL);
  assert.throws(() => channelCommissionBps("pro", "MARKETPLACE", "2027-01-flat"), /commission_policy_not_by_channel/);
});

test("reduceri: baza e prețul plătit după reducerea furnizorului; reducerile Artfest nu scad suma furnizorului", () => {
  const full = snap(FINAL, "basic", "MARKETPLACE");
  // reducerea furnizorului e deja în prețul liniei (100 -> 90)
  const vendorDiscount = snap(FINAL, "basic", "MARKETPLACE", [line({ price: 90, vendorDiscountAmount: 20 })]);
  assert.deepEqual([vendorDiscount.commissionBase, vendorDiscount.commissionAmount], [180, 9]);
  // reducerea suportată de Artfest: comisionul rămâne pe valoarea întreagă, furnizorul primește mai mult, nu mai puțin
  const platformDiscount = snap(FINAL, "basic", "MARKETPLACE", [line({ platformDiscountAmount: 30 })]);
  assert.equal(platformDiscount.commissionAmount, full.commissionAmount);
  assert.ok(platformDiscount.earning.vendorNet >= full.earning.vendorNet);
  // Pro / Business: 0% indiferent de reduceri
  for (const plan of ["pro", "business"]) {
    for (const it of [line({ price: 90, vendorDiscountAmount: 20 }), line({ platformDiscountAmount: 30 })]) {
      const row = snap(FINAL, plan, "MARKETPLACE", [it]);
      assert.deepEqual([row.commissionBps, row.commissionAmount], [0, 0], plan);
      assert.ok(row.earning.vendorNet >= row.commissionBase, plan);
    }
  }
});

test("transportul și procesarea plăților nu intră în baza comisionului", () => {
  const plain = snap(FINAL, "basic", "MARKETPLACE");
  const shipped = buildCommissionSnapshot({
    shipment: { ...shipment, price: 35, stripeFeeAllocated: 4.2 },
    items: [line()],
    terms: terms(FINAL, "basic"),
    salesChannel: "MARKETPLACE",
  });
  assert.deepEqual([shipped.commissionBase, shipped.commissionAmount], [plain.commissionBase, plain.commissionAmount]);
  assert.deepEqual([shipped.commissionBase, shipped.commissionAmount], [200, 10]);
});

test("activarea: 2027-02-channel până la data nouă, 2027-03-final după; comenzile plasate își păstrează snapshot-ul", () => {
  // starea de pe DEV: 2027-02-channel în vigoare
  const dev = { code: "basic", meta: { commissionPolicy: { version: CHANNEL, effectiveFrom: "2026-12-17T11:07:41.000Z" } } };
  const { meta, change } = planActivationChange({ basicPlan: dev, from: "now", now: NOW, version: FINAL });
  assert.equal(change, "set");
  assert.deepEqual(meta.commissionPolicy.previous, { version: CHANNEL, effectiveFrom: "2026-12-17T11:07:41.000Z" });
  assert.equal(meta.commissionPolicy.version, FINAL);
  const after = { ...dev, meta };
  assert.equal(resolveCommissionPolicy(after, new Date(NOW.getTime() - 1)).version, CHANNEL, "înainte de activare");
  assert.equal(resolveCommissionPolicy(after, NOW).version, FINAL);
  // o programare viitoare: până atunci rămâne 2027-02-channel
  const scheduled = planActivationChange({ basicPlan: dev, from: days(3).toISOString(), now: NOW, version: FINAL });
  const sched = { ...dev, meta: scheduled.meta };
  assert.equal(resolveCommissionPolicy(sched, days(1)).version, CHANNEL);
  assert.equal(publicCommissionPolicy(resolveCommissionPolicy(sched, days(1))).scheduled.version, FINAL);
  assert.equal(resolveCommissionPolicy(sched, days(3)).version, FINAL);
  // a doua activare a aceleiași versiuni e refuzată; o dată din trecut e refuzată
  assert.throws(() => planActivationChange({ basicPlan: after, from: "now", now: days(1), version: FINAL }), /deja în vigoare/);
  assert.throws(() => planActivationChange({ basicPlan: dev, from: days(-2).toISOString(), now: NOW, version: FINAL }), /trecut/);
  // comanda plasată sub 2027-02-channel are procentul fixat; activarea nu are cum să-l rescrie (snapshot imuabil)
  const old = snap(CHANNEL, "pro", "MARKETPLACE");
  assert.deepEqual([old.commissionBps, old.commissionAmount, old.rulesVersion], [500, 10, CHANNEL]);
});

test("forma publică: Basic fără procent pe domeniu în interfață, manualRates incluse", () => {
  const pub = publicCommissionPolicy(resolveCommissionPolicy({ code: "basic", meta: { commissionPolicy: { version: FINAL, effectiveFrom: days(-1).toISOString() } } }, NOW));
  assert.deepEqual([pub.version, pub.flat, pub.byChannel], [FINAL, true, true]);
  assert.deepEqual(pub.rates, { basic: 500, pro: 0, business: 0 });
  assert.deepEqual([pub.ownStoreRates.pro, pub.ownStoreRates.business], [0, 0]);
  assert.deepEqual(pub.manualRates, { basic: 0, pro: 0, business: 0 });
});

// abonamente: planul EFECTIV la plasare (upgrade, downgrade, expirare, reactivare)
const planRow = (code) => ({ id: `plan-${code}`, ...SUBSCRIPTION_PLAN_DEFINITIONS.find((p) => p.code === code) });
const basicFinal = { ...planRow("basic"), meta: { ...(planRow("basic").meta || {}), commissionPolicy: { version: FINAL, effectiveFrom: days(-10).toISOString() } } };
const sub = (code, extra = {}) => ({
  id: `sub-${code}-${extra.id || ""}`, vendorId: "v1", status: "active", startAt: days(-30), createdAt: days(-30), updatedAt: days(-30),
  endAt: days(30), trialEndsAt: null, stripeSubscriptionId: null, plan: planRow(code), ...extra,
});
const fakeDb = (subs) => ({
  vendorSubscription: { findMany: async ({ where }) => subs.filter((s) => where.vendorId.in.includes(s.vendorId)) },
  subscriptionPlan: { findUnique: async () => basicFinal },
});
async function placed(subs, at = NOW, channel = "MARKETPLACE") {
  // ca la plasarea unei comenzi noi: planul efectiv ACUM (fără `at`, care e doar pentru comenzile istorice)
  const effective = await getEffectivePlan("v1", { db: fakeDb(subs), now: at });
  assert.equal(effective.commissionPolicyVersion, FINAL);
  return buildCommissionSnapshot({ shipment, items: [line()], terms: effective, salesChannel: channel });
}

test("upgrade, downgrade, expirare, reactivare: procentul planului efectiv la plasare", async () => {
  // Basic -> Pro (upgrade): comenzile noi 0%
  assert.equal((await placed([])).commissionBps, 500, "fără abonament = Basic");
  assert.equal((await placed([sub("pro")])).commissionBps, 0, "upgrade la Pro");
  assert.equal((await placed([sub("business")])).commissionBps, 0, "Business");
  // expirare / plată eșuată -> Basic 5% în marketplace
  assert.equal((await placed([sub("pro", { status: "expired", endAt: days(-1) })])).commissionBps, 500, "expirat");
  assert.equal((await placed([sub("pro", { status: "past_due" })])).commissionBps, 500, "past_due");
  // anulat la final de perioadă: 0% până la endAt, apoi Basic (downgrade)
  assert.equal((await placed([sub("pro", { status: "canceled_at_period_end", endAt: days(2) })])).commissionBps, 0);
  assert.equal((await placed([sub("pro", { status: "canceled_at_period_end", endAt: days(-1) })])).commissionBps, 500);
  // reactivare: abonament nou activ după unul expirat -> din nou 0%
  const reactivated = [sub("pro", { id: "vechi", status: "expired", startAt: days(-90), createdAt: days(-90), endAt: days(-40) }), sub("pro", { id: "nou", startAt: days(-1), createdAt: days(-1) })];
  assert.equal((await placed(reactivated)).commissionBps, 0, "reactivat");
  // comenzile manuale: 0% pe orice plan, inclusiv după expirare
  assert.equal((await placed([sub("pro", { status: "expired", endAt: days(-1) })], NOW, "VENDOR_MANUAL")).commissionBps, 0);
});

test("asistentul AI: politica finală, fără procent Basic pe domeniu și fără 5% la Pro", () => {
  const text = channelCommissionSummary(FINAL);
  assert.match(text, /Basic: 5% comision pentru comenzile din Artfest Marketplace/);
  assert.match(text, /Pro și Business: 0% comision Artfest din vânzări/);
  assert.match(text, /nu este disponibil pe Basic/);
  assert.match(text, /introduse manual în panou nu au comision Artfest \(0%/);
  assert.doesNotMatch(text, /Pro 5%|Business 5%/);
  assert.match(FINAL_COMMISSION_FAQ[1].a, /pe Pro și Business 0% oriunde/);
  const manifest = { id: "subscriptions-plans", description: "Planuri", faq: [{ q: "Cât e comisionul?", a: "12% vechi" }, { q: "Altceva", a: "x" }] };
  const policy = resolveCommissionPolicy(basicFinal, NOW);
  const adapted = manifestForCommissionPolicy(manifest, policy);
  assert.match(adapted.description, /Pro și Business: 0% comision Artfest din vânzări/);
  assert.ok(!adapted.faq.some((f) => /12% vechi/.test(f.a)), "răspunsul vechi despre procent e scos");
  // 2027-02-channel: textul vechi își păstrează procentele
  assert.match(channelCommissionSummary(CHANNEL), /Pro 5%, Business 5%/);
});
