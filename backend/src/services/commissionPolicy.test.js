// src/services/commissionPolicy.test.js
//
// Politica de comision unică (Basic 5%, Pro 0%, Business 0%): rezolvarea după data de intrare în vigoare,
// planul efectiv, scriptul de activare, seed-ul (păstrează activarea) și cunoștințele asistentului AI.
// Fluxurile de bani (checkout, ledger, retururi, facturi) sunt în routes/orderCommissionSnapshot.e2e.test.js.
//
// Rulare: node --test src/services/commissionPolicy.test.js

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://test:test@127.0.0.1:5/blocat";

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FLAT_COMMISSION_POLICY_VERSION as FLAT,
  FLAT_PLAN_COMMISSIONS,
  LEGACY_COMMISSION_POLICY_VERSION as LEGACY,
  basePlanCode,
  flatCommissionBps,
} from "../config/commissionPolicy.js";
import { PLAN_COMMISSIONS, SUBSCRIPTION_PLAN_DEFINITIONS } from "../config/subscriptionPlans.js";
import { commissionPolicyActivation, publicCommissionPolicy, ratesUnderPolicy, resolveCommissionPolicy } from "./commissionPolicy.js";
import { CHANNEL_COMMISSION_POLICY_VERSION as CHANNEL, CHANNEL_PLAN_COMMISSIONS, channelCommissionBps } from "../config/commissionPolicy.js";
import { getEffectivePlan } from "./effectivePlan.js";

const NOW = new Date("2027-01-15T10:00:00Z");
const DAY = 86400000;
const at = (d) => new Date(NOW.getTime() + d * DAY);
const definition = (code) => structuredClone(SUBSCRIPTION_PLAN_DEFINITIONS.find((p) => p.code === code));
const basicWith = (commissionPolicy) => ({ ...definition("basic"), meta: { ...definition("basic").meta, commissionPolicy } });
const activation = (effectiveFrom, version = FLAT) => ({ version, effectiveFrom: effectiveFrom.toISOString() });

/* ---------- sursa unică ---------- */

test("procentele politicii unice: Basic 5%, Pro 0%, Business 0%; planurile necunoscute -> Basic", () => {
  assert.deepEqual({ ...FLAT_PLAN_COMMISSIONS }, { basic: 500, pro: 0, business: 0 });
  assert.deepEqual(["basic", "pro", "business", "premium", null, "pro_legacy_14900", "business_legacy_29900_2"].map(flatCommissionBps), [500, 0, 0, 500, 500, 0, 0]);
  assert.equal(basePlanCode("pro_legacy_14900"), "pro");
  assert.equal(LEGACY, "2026-12");
});

/* ---------- activarea ---------- */

test("fără activare, activare invalidă sau versiune necunoscută -> politica actuală", () => {
  for (const meta of [undefined, null, "x", { version: FLAT }, { version: FLAT, effectiveFrom: "nu-e-dată" }, activation(at(-1), LEGACY), activation(at(-1), "2099-xx")]) {
    const plan = meta === undefined ? definition("basic") : basicWith(meta);
    assert.equal(commissionPolicyActivation(plan), null, JSON.stringify(meta));
    const policy = resolveCommissionPolicy(plan, NOW);
    assert.deepEqual([policy.version, policy.flat, policy.scheduled], [LEGACY, false, null]);
  }
  assert.equal(resolveCommissionPolicy(null, NOW).version, LEGACY);
});

test("activare viitoare -> programată, încă politica actuală; de la data respectivă (inclusiv) -> politica unică", () => {
  const plan = basicWith(activation(at(2)));
  const before = resolveCommissionPolicy(plan, NOW);
  assert.deepEqual([before.version, before.scheduled.version, before.scheduled.effectiveFrom.toISOString()], [LEGACY, FLAT, at(2).toISOString()]);
  for (const t of [at(2), at(3)]) {
    const p = resolveCommissionPolicy(plan, t);
    assert.deepEqual([p.version, p.flat, p.effectiveFrom.toISOString(), p.scheduled], [FLAT, true, at(2).toISOString(), null]);
  }
});

test("procentele sub fiecare politică; forma publică nu expune date interne", () => {
  const legacy = resolveCommissionPolicy(null, NOW);
  const flat = resolveCommissionPolicy(basicWith(activation(at(-1))), NOW);
  assert.deepEqual(ratesUnderPolicy(legacy, "pro", { artfestOrdersBps: 500, ownOrdersBps: 0 }), { artfestOrdersBps: 500, ownOrdersBps: 0 });
  for (const [code, bps] of [["basic", 500], ["pro", 0], ["business", 0]]) {
    assert.deepEqual(ratesUnderPolicy(flat, code, { artfestOrdersBps: 1200, ownOrdersBps: 500 }), { artfestOrdersBps: bps, ownOrdersBps: bps });
  }
  assert.deepEqual(publicCommissionPolicy(flat), {
    version: FLAT, flat: true, byChannel: false, effectiveFrom: at(-1).toISOString(), rates: { basic: 500, pro: 0, business: 0 }, ownStoreRates: null, scheduled: null,
  });
  const scheduled = publicCommissionPolicy(resolveCommissionPolicy(basicWith(activation(at(1))), NOW));
  assert.deepEqual([scheduled.flat, scheduled.rates, scheduled.scheduled.rates.basic], [false, null, 500]);
});

/* ---------- planul efectiv ---------- */

function fakeDb({ basicMeta, subscriptions = [] }) {
  const basic = basicMeta === undefined ? { id: "plan-basic", ...definition("basic") } : { id: "plan-basic", ...basicWith(basicMeta) };
  return {
    subscriptionPlan: { findUnique: async ({ where }) => (where.code === "basic" ? basic : null) },
    vendorSubscription: { findMany: async () => subscriptions },
  };
}
const sub = (code, extra = {}) => ({
  id: `sub-${code}`, vendorId: "v1", status: "active", startAt: at(-30), createdAt: at(-30), endAt: at(30), trialEndsAt: null,
  plan: { id: `plan-${code}`, ...definition(code) }, ...extra,
});

test("planul efectiv sub politica unică: procent unic pe plan, inclusiv expirare, past_due și grație", async () => {
  const cases = [
    ["Basic", [sub("basic")], "basic", 500],
    ["Pro", [sub("pro")], "pro", 0],
    ["Business", [sub("business")], "business", 0],
    ["fără abonament", [], "basic", 500],
    ["Pro expirat", [sub("pro", { endAt: at(-5) })], "basic", 500],
    ["Business past_due după grație", [sub("business", { status: "past_due", endAt: at(-5), stripeSubscriptionId: "sub_x" })], "basic", 500],
    ["Pro în grație", [sub("pro", { status: "past_due", endAt: at(-1), stripeSubscriptionId: "sub_x" })], "pro", 0],
    ["Pro arhivat", [{ ...sub("pro"), plan: { ...sub("pro").plan, code: "pro_legacy_14900" } }], "pro_legacy_14900", 0],
  ];
  for (const [label, subscriptions, planCode, bps] of cases) {
    const plan = await getEffectivePlan("v1", { db: fakeDb({ basicMeta: activation(at(-1)), subscriptions }), now: NOW });
    assert.deepEqual(
      [plan.planCode, plan.artfestOrdersBps, plan.ownOrdersBps, plan.commissionFlat, plan.commissionPolicyVersion],
      [planCode, bps, bps, true, FLAT],
      label
    );
  }
});

test("planul efectiv fără activare: procentele actuale, neschimbate (regresie)", async () => {
  for (const code of ["basic", "pro", "business"]) {
    const plan = await getEffectivePlan("v1", { db: fakeDb({ subscriptions: [sub(code)] }), now: NOW });
    assert.deepEqual([plan.artfestOrdersBps, plan.ownOrdersBps, plan.commissionFlat], [PLAN_COMMISSIONS[code].artfestOrdersBps, PLAN_COMMISSIONS[code].ownOrdersBps, false]);
  }
});

test("comenzile istorice (planul la o dată din trecut) rămân pe regula veche, chiar cu politica activă", async () => {
  const db = fakeDb({ basicMeta: activation(at(-10)), subscriptions: [sub("pro", { startAt: at(-60), createdAt: at(-60) })] });
  const plan = await getEffectivePlan("v1", { at: at(-20), db, now: NOW });
  assert.deepEqual([plan.commissionFlat, plan.artfestOrdersBps], [false, PLAN_COMMISSIONS.pro.artfestOrdersBps]);
});

/* ---------- scriptul de activare ---------- */

test("scriptul de activare: dată viitoare sau acum; refuză trecutul; anularea în vigoare cere --force", async () => {
  const { planActivationChange } = await import("../../scripts/commissionPolicyActivation.mjs");
  const basic = definition("basic");

  const set = planActivationChange({ basicPlan: basic, from: at(5).toISOString(), now: NOW });
  assert.equal(set.change, "set");
  assert.deepEqual(set.meta.commissionPolicy, { version: FLAT, effectiveFrom: at(5).toISOString(), setAt: NOW.toISOString() });
  assert.deepEqual({ ...set.meta, commissionPolicy: undefined }, { ...basic.meta, commissionPolicy: undefined }, "restul meta-ului rămâne");
  assert.equal(basic.meta.commissionPolicy, undefined, "planul primit nu e modificat");

  assert.equal(planActivationChange({ basicPlan: basic, from: "now", now: NOW }).meta.commissionPolicy.effectiveFrom, NOW.toISOString());
  assert.throws(() => planActivationChange({ basicPlan: basic, from: at(-1).toISOString(), now: NOW }), /trecut/);
  assert.throws(() => planActivationChange({ basicPlan: basic, from: "mâine", now: NOW }), /validă/);
  assert.throws(() => planActivationChange({ basicPlan: null, from: "now", now: NOW }), /Basic lipsește/);
  assert.equal(planActivationChange({ basicPlan: basic, now: NOW }).change, "none");

  const scheduled = basicWith(activation(at(5)));
  assert.equal(planActivationChange({ basicPlan: scheduled, clear: true, now: NOW }).change, "clear");
  const active = basicWith(activation(at(-1)));
  assert.throws(() => planActivationChange({ basicPlan: active, clear: true, now: NOW }), /--force/);
  const cleared = planActivationChange({ basicPlan: active, clear: true, force: true, now: NOW });
  assert.deepEqual([cleared.change, cleared.meta.commissionPolicy], ["clear", undefined]);
  assert.equal(planActivationChange({ basicPlan: basic, clear: true, now: NOW }).change, "none");
});

/* ---------- seed-ul ---------- */

test("seed-ul abonamentelor păstrează activarea politicii și nu schimbă procentele planurilor", async () => {
  const { seedSubscriptionPlans } = await import("../../prisma/seed-subscription-plans.mjs");
  const rows = SUBSCRIPTION_PLAN_DEFINITIONS.map((d, i) => ({ id: `p${i}`, isActive: true, ...structuredClone(d) }));
  const basic = rows.find((r) => r.code === "basic");
  basic.meta = { ...basic.meta, commissionPolicy: activation(at(-1)) };
  const updates = [];
  const tx = {
    subscriptionPlan: {
      findUnique: async ({ where }) => rows.find((r) => r.code === where.code) || null,
      update: async (args) => { updates.push(args); return args; },
      create: async (args) => { updates.push(args); return args; },
    },
  };
  const db = { $transaction: (fn) => fn(tx) };
  const actions = await seedSubscriptionPlans(db, { log: () => {} });
  assert.deepEqual(actions.map((a) => a.action), SUBSCRIPTION_PLAN_DEFINITIONS.map(() => "unchanged"));
  assert.equal(updates.length, 0);

  // meta schimbat în configurație -> actualizat, dar activarea rămâne
  basic.meta = { termsVersion: "vechi", commissionPolicy: activation(at(-1)) };
  await seedSubscriptionPlans(db, { log: () => {} });
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].data.meta.commissionPolicy, activation(at(-1)));
  assert.equal(updates[0].data.commissionBps, undefined);
});

/* ---------- asistentul AI ---------- */

test("asistentul AI: sub politica actuală manifestele rămân identice; sub cea unică, răspunsurile despre comision se înlocuiesc", async () => {
  const { manifestForCommissionPolicy, commissionPolicyPromptSection, currentCommissionPolicy, resetCommissionPolicyCache } =
    await import("../ai/commissionPolicyKnowledge.js");
  const { SUBSCRIPTIONS_PLANS_MANIFEST } = await import("../ai/manifests/subscriptionsPlans.manifest.js");
  const legacy = resolveCommissionPolicy(null, NOW);
  const flat = resolveCommissionPolicy(basicWith(activation(at(-1))), NOW);

  assert.equal(manifestForCommissionPolicy(SUBSCRIPTIONS_PLANS_MANIFEST, legacy), SUBSCRIPTIONS_PLANS_MANIFEST);
  assert.equal(commissionPolicyPromptSection(legacy), "");

  const adapted = manifestForCommissionPolicy(SUBSCRIPTIONS_PLANS_MANIFEST, flat);
  assert.match(adapted.description, /^POLITICA DE COMISION ÎN VIGOARE/);
  const commissionAnswers = adapted.faq.filter((e) => /comision/i.test(e.q)).map((e) => e.a).join(" ");
  assert.match(commissionAnswers, /Basic 5%, Pro 0%, Business 0%/);
  assert.doesNotMatch(commissionAnswers, /12%/);
  assert.match(commissionPolicyPromptSection(flat), /Basic 5%/);
  const unrelated = { id: "x", description: "livrare", faq: [{ q: "Cum livrez?", a: "Cu curierul." }] };
  assert.equal(manifestForCommissionPolicy(unrelated, flat), unrelated);

  // citirea din DB: cache, iar la eroare -> politica actuală
  resetCommissionPolicyCache();
  let reads = 0;
  const db = { subscriptionPlan: { findUnique: async () => { reads += 1; return basicWith(activation(at(-1))); } } };
  assert.equal((await currentCommissionPolicy({ db, now: NOW })).version, FLAT);
  assert.equal((await currentCommissionPolicy({ db, now: new Date(NOW.getTime() + 1000) })).version, FLAT);
  assert.equal(reads, 1);
  resetCommissionPolicyCache();
  const broken = { subscriptionPlan: { findUnique: async () => { throw new Error("db down"); } } };
  assert.equal((await currentCommissionPolicy({ db: broken, now: NOW })).version, LEGACY);
  resetCommissionPolicyCache();
});

/* ---------- politica pe canal de vânzare (2027-02-channel) - pregătită, NEactivată ---------- */

test("politica pe canal: marketplace 5% pentru toate planurile; domeniu propriu Pro/Business 0%; comenzi manuale 0% pe orice plan", () => {
  assert.deepEqual({ ...CHANNEL_PLAN_COMMISSIONS.MARKETPLACE }, { basic: 500, pro: 500, business: 500 });
  assert.deepEqual({ ...CHANNEL_PLAN_COMMISSIONS.OWN_STORE }, { basic: 500, pro: 0, business: 0 });
  assert.deepEqual({ ...CHANNEL_PLAN_COMMISSIONS.VENDOR_MANUAL }, { basic: 0, pro: 0, business: 0 });
  // canal lipsă / necunoscut -> eroare, niciun procent ales arbitrar
  for (const channel of [null, undefined, "", "own_store", "ALTCEVA"]) assert.throws(() => channelCommissionBps("pro", channel), /sales_channel_invalid/, String(channel));
  assert.equal(channelCommissionBps("basic", "VENDOR_MANUAL"), 0);
  assert.equal(channelCommissionBps("pro_legacy_14900", "OWN_STORE"), 0);
  assert.equal(channelCommissionBps("premium", "OWN_STORE"), 500, "plan necunoscut -> Basic");
});

test("politica pe canal nu e activă nicăieri implicit: fără activare explicită rămâne politica de azi", () => {
  assert.equal(resolveCommissionPolicy(definition("basic"), NOW).version, LEGACY);
  // pe un plan cu politica unică activă, politica pe canal nu apare fără activarea ei
  assert.equal(resolveCommissionPolicy(basicWith(activation(at(-1))), NOW).version, FLAT);
});

test("activarea pe canal programată peste politica unică: până la dată rămâne politica unică (previous), apoi cea pe canal", () => {
  const meta = { ...activation(at(3), CHANNEL), previous: activation(at(-10), FLAT) };
  const plan = basicWith(meta);
  const before = resolveCommissionPolicy(plan, NOW);
  assert.deepEqual([before.version, before.flat, before.scheduled.version], [FLAT, true, CHANNEL]);
  const after = resolveCommissionPolicy(plan, at(3));
  assert.deepEqual([after.version, after.byChannel, after.scheduled], [CHANNEL, true, null]);
  // previous invalid (mai nou decât activarea sau necunoscut) -> ignorat, rămâne politica de azi
  for (const previous of [activation(at(4), FLAT), activation(at(-1), "2099-xx")]) {
    assert.equal(resolveCommissionPolicy(basicWith({ ...activation(at(3), CHANNEL), previous }), NOW).version, LEGACY);
  }
});

test("procentele sub politica pe canal: marketplace + domeniu propriu + harta completă; forma publică plată", () => {
  const policy = resolveCommissionPolicy(basicWith(activation(at(-1), CHANNEL)), NOW);
  assert.deepEqual(ratesUnderPolicy(policy, "pro", PLAN_COMMISSIONS.pro), {
    artfestOrdersBps: 500,
    ownOrdersBps: 0,
    commissionByChannel: { MARKETPLACE: 500, OWN_STORE: 0, VENDOR_MANUAL: 0 },
  });
  assert.deepEqual(ratesUnderPolicy(policy, "basic", PLAN_COMMISSIONS.basic).commissionByChannel, { MARKETPLACE: 500, OWN_STORE: 500, VENDOR_MANUAL: 0 });
  const pub = publicCommissionPolicy(policy);
  assert.deepEqual([pub.version, pub.flat, pub.byChannel], [CHANNEL, true, true]);
  assert.deepEqual(pub.rates, { basic: 500, pro: 500, business: 500 });
  assert.deepEqual(pub.ownStoreRates, { basic: 500, pro: 0, business: 0 });
  const scheduled = publicCommissionPolicy(resolveCommissionPolicy(basicWith({ ...activation(at(2), CHANNEL), previous: activation(at(-5)) }), NOW));
  assert.deepEqual([scheduled.version, scheduled.scheduled.version, scheduled.scheduled.byChannel, scheduled.scheduled.ownStoreRates.pro], [FLAT, CHANNEL, true, 0]);
});

test("scriptul de activare --version: păstrează politica în vigoare ca previous; anularea programării revine la ea", async () => {
  const { planActivationChange } = await import("../../scripts/commissionPolicyActivation.mjs");
  const flatActive = basicWith({ ...activation(at(-10)), setAt: at(-11).toISOString() });
  const set = planActivationChange({ basicPlan: flatActive, from: at(5).toISOString(), version: CHANNEL, now: NOW });
  assert.equal(set.change, "set");
  assert.equal(set.meta.commissionPolicy.version, CHANNEL);
  assert.deepEqual([set.meta.commissionPolicy.previous.version, set.meta.commissionPolicy.previous.effectiveFrom], [FLAT, at(-10).toISOString()]);
  assert.equal(resolveCommissionPolicy({ ...flatActive, meta: set.meta }, NOW).version, FLAT, "până la dată: politica unică, nu cea veche");
  assert.throws(() => planActivationChange({ basicPlan: flatActive, from: "now", version: "2099-xx", now: NOW }), /versiun/i);
  assert.throws(() => planActivationChange({ basicPlan: flatActive, from: "now", version: FLAT, now: NOW }), /deja/);

  const cleared = planActivationChange({ basicPlan: { ...flatActive, meta: set.meta }, clear: true, now: NOW });
  assert.equal(cleared.change, "clear");
  assert.equal(cleared.meta.commissionPolicy.version, FLAT, "anularea programării nu întoarce la politica veche");
  assert.equal(resolveCommissionPolicy({ ...flatActive, meta: cleared.meta }, NOW).version, FLAT);
});

test("asistentul AI sub politica pe canal: rezumat cu ambele canale, fără afirmația „indiferent de proveniență”", async () => {
  const { manifestForCommissionPolicy, commissionPolicyPromptSection, channelCommissionSummary } = await import("../ai/commissionPolicyKnowledge.js");
  const policy = resolveCommissionPolicy(basicWith(activation(at(-1), CHANNEL)), NOW);
  const text = channelCommissionSummary();
  assert.match(text, /Artfest Marketplace: Basic 5%, Pro 5%, Business 5%/);
  assert.match(text, /domeniul propriu.*Pro 0%, Business 0%/);
  assert.match(commissionPolicyPromptSection(policy), /canalul de vânzare/);
  const manifest = { id: "subscriptions-plans", description: "Comision 12%", faq: [{ q: "Cât e comisionul?", a: "12%" }] };
  const out = manifestForCommissionPolicy(manifest, policy);
  assert.ok(out.faq.some((e) => /Pot să nu mai apar în marketplace/.test(e.q)));
  assert.ok(!out.faq.some((e) => e.a === "12%"));
});
