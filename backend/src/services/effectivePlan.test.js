// Planul efectiv (services/effectivePlan.js) - fără bază de date, fără rețea.
// Rulare: node --test src/services/effectivePlan.test.js

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://test:test@127.0.0.1:5/x";

import { test } from "node:test";
import assert from "node:assert/strict";
import { SUBSCRIPTION_PLAN_DEFINITIONS } from "../config/subscriptionPlans.js";
import { currentSubscriptionWhere, getEffectivePlan, planCommissionRates, planRights } from "./effectivePlan.js";

const DAY = 86400000;
const days = (n) => new Date(Date.now() + n * DAY);
const plan = (code) => ({ id: `plan-${code}`, ...SUBSCRIPTION_PLAN_DEFINITIONS.find((p) => p.code === code) });

const sub = (code, extra = {}) => ({
  id: `sub-${code}`, vendorId: "v1", status: "active", startAt: days(-30), createdAt: days(-30), updatedAt: days(-30),
  endAt: days(30), trialEndsAt: null, stripeSubscriptionId: null, plan: typeof code === "string" ? plan(code) : code, ...extra,
});

// orice altă metodă (create / update) ar arunca: determinarea planului doar citește
const fakeDb = (subs, basic = plan("basic")) => ({
  vendorSubscription: { findMany: async ({ where }) => subs.filter((s) => where.vendorId.in.includes(s.vendorId)) },
  subscriptionPlan: { findUnique: async () => basic },
});

const rates = async (subs, opts = {}) => {
  const p = await getEffectivePlan("v1", { db: fakeDb(subs, opts.basic), at: opts.at });
  return [p.planCode, p.artfestOrdersBps, p.ownOrdersBps];
};

test("planurile valide: Basic 12/5, Pro 5/0, Business 3/0", async () => {
  assert.deepEqual(await rates([sub("basic")]), ["basic", 1200, 500]);
  assert.deepEqual(await rates([sub("pro")]), ["pro", 500, 0]);
  assert.deepEqual(await rates([sub("business")]), ["business", 300, 0]);
});

test("fără abonament -> Basic 12/5, și când rândul Basic lipsește din DB", async () => {
  assert.deepEqual(await rates([]), ["basic", 1200, 500]);
  assert.deepEqual(await rates([], { basic: null }), ["basic", 1200, 500]);
  assert.deepEqual(await rates([sub("pro", { vendorId: "alt-vendor" })]), ["basic", 1200, 500]);
});

test("plan plătit invalid -> Basic, indiferent de statusul rămas în DB", async () => {
  for (const [label, extra] of Object.entries({
    "active, dar perioada a trecut": { endAt: days(-1) },
    expired: { status: "expired", endAt: days(-1) },
    "anulat imediat": { status: "canceled", endAt: days(-1), stripeSubscriptionId: "s" },
    "anulat imediat, cu trial neconsumat": { status: "canceled", endAt: days(-1), trialEndsAt: days(5) },
    past_due: { status: "past_due" },
    unpaid: { status: "unpaid" },
    "checkout neterminat": { status: "pending" },
    "începe în viitor": { startAt: days(1) },
  })) {
    assert.deepEqual(await rates([sub("pro", extra)]), ["basic", 1200, 500], label);
  }
});

test("anulat la final de perioadă -> beneficiile rămân până la endAt, apoi Basic", async () => {
  assert.deepEqual(await rates([sub("pro", { status: "canceled_at_period_end", endAt: days(2) })]), ["pro", 500, 0]);
  assert.deepEqual(await rates([sub("pro", { status: "canceled_at_period_end", endAt: days(-1) })]), ["basic", 1200, 500]);
});

test("plan plătit valid + Basic pornit mai târziu -> câștigă planul plătit; între două plătite, cel mai recent", async () => {
  assert.deepEqual(await rates([sub("basic", { startAt: days(-1) }), sub("pro")]), ["pro", 500, 0]);
  assert.deepEqual(await rates([sub("pro"), sub("business", { startAt: days(-1) })]), ["business", 300, 0]);
});

test("trial acordat din Admin (endAt prelungit odată cu trialul) -> valid", async () => {
  assert.deepEqual(await rates([sub("pro", { status: "expired", trialEndsAt: days(5), endAt: days(5) })]), ["pro", 500, 0]);
});

test("0% doar dacă e declarat: commissionBps 0 din DEFAULT-ul coloanei nu înseamnă gratuit", () => {
  assert.equal(planCommissionRates({ code: "basic", commissionBps: 0 }).artfestOrdersBps, 1200);
  assert.equal(planCommissionRates({ code: "pro", commissionBps: 0 }).artfestOrdersBps, 500);
  assert.equal(planCommissionRates({ code: "promo", commissionBps: 0, meta: { commissions: { productsBps: 0 } } }).artfestOrdersBps, 0);
  assert.deepEqual(planCommissionRates(null), { artfestOrdersBps: 1200, ownOrdersBps: 500 });
});

test("planurile istorice își păstrează termenii: comisionul din rândul lor, comenzi proprii 5%", async () => {
  const legacy = { id: "old", code: "pro_legacy_4900", name: "Pro", commissionBps: 800, meta: { commissions: { productsBps: 800 } } };
  assert.deepEqual(await rates([sub(legacy)]), ["pro_legacy_4900", 800, 500]);
});

test("comandă veche: planul de la data ei; fără plan valid atunci, regula veche, nu Basic 12% de azi", async () => {
  const history = [
    sub("pro", { status: "canceled", startAt: days(-60), endAt: days(-20), stripeSubscriptionId: "s1" }),
    sub("basic", { startAt: days(-20) }),
  ];
  assert.equal((await rates(history, { at: days(-40) }))[0], "pro");
  assert.equal((await rates(history, { at: days(-10) }))[0], "basic");
  // niciun abonament existent la acea dată -> 0%, marcat pentru verificare
  const late = [sub("basic", { startAt: days(-20), createdAt: days(-20) })];
  assert.deepEqual((await rates(late, { at: days(-90) })).slice(0, 2), ["basic", 0]);
  assert.equal((await getEffectivePlan("v1", { db: fakeDb(late), at: days(-90) })).isHistoricalWithoutPlan, true);
  assert.deepEqual(await rates(late), ["basic", 1200, 500]); // comenzile noi
  // abonament expirat înainte de comandă -> procentul lui, cel salvat pe plan
  const expired = sub({ ...plan("basic"), commissionBps: 1000 }, { status: "expired", startAt: days(-90), createdAt: days(-90), endAt: days(-60) });
  assert.deepEqual((await rates([expired], { at: days(-40) })).slice(0, 2), ["basic", 1000]);
  // plata a eșuat după comandă / înainte de comandă
  assert.equal((await rates([sub("pro", { status: "past_due", updatedAt: days(-5) })], { at: days(-10) }))[0], "pro");
  assert.equal((await rates([sub("pro", { status: "past_due", updatedAt: days(-5) })], { at: days(-2) }))[0], "pro");
  assert.equal((await rates([sub("pro", { status: "past_due", updatedAt: days(-5) })]))[0], "basic"); // comandă nouă
});

test("grație: 3 zile de la finalul perioadei plătite, doar pentru reînnoirea unui abonament Stripe", async () => {
  const unpaid = (extra) => sub("pro", { status: "past_due", stripeSubscriptionId: "s", endAt: days(-2.9), ...extra });
  assert.deepEqual(await rates([sub("basic"), unpaid()]), ["pro", 500, 0]);
  assert.equal((await getEffectivePlan("v1", { db: fakeDb([unpaid()]) })).inGrace, true);
  // reînnoire încă în curs de încasare: Stripe e „active”, perioada plătită a trecut
  assert.deepEqual(await rates([unpaid({ status: "active", endAt: days(-0.01) })]), ["pro", 500, 0]);

  for (const [label, extra] of Object.entries({
    "peste 3 zile": { endAt: days(-3.01) },
    "peste 3 zile, actualizat acum de o nouă încercare": { endAt: days(-3.01), updatedAt: days(0) },
    "anulare voluntară": { status: "canceled_at_period_end", endAt: days(-0.1) },
    "fără Stripe": { stripeSubscriptionId: null },
    "prima plată eșuată": { status: "pending" },
    unpaid: { status: "unpaid" },
  })) {
    assert.deepEqual(await rates([sub("basic"), unpaid(extra)]), ["basic", 1200, 500], label);
  }
});

test("filtrul Prisma are aceeași regulă: past_due doar în grație, niciodată unpaid / pending", () => {
  const now = new Date();
  const clauses = currentSubscriptionWhere("v1", now).OR;
  const pastDue = clauses.filter((c) => c.status.in.includes("past_due"));
  assert.equal(pastDue.length, 1);
  assert.deepEqual(pastDue[0].stripeSubscriptionId, { not: null });
  assert.deepEqual(pastDue[0].endAt, { gt: new Date(now.getTime() - 3 * DAY), lte: now });
  assert.ok(clauses.some((c) => c.status.in.includes("canceled_at_period_end") && c.endAt?.gt === now));
  for (const s of ["unpaid", "pending"]) assert.ok(clauses.every((c) => !c.status.in.includes(s)));
});

test("drepturile planului: publicarea magazinului propriu cere plan plătit ȘI funcția implementată", async () => {
  const rights = async (subs) => planRights(await getEffectivePlan("v1", { db: fakeDb(subs) }));
  assert.deepEqual(await rights([sub("pro")]), {
    planCode: "pro",
    isPaidPlan: true,
    inGrace: false,
    canPublishOwnStore: false,
    canUsePremiumTemplates: false,
    canRemovePlatformCredit: false, // white-label: beneficiu planificat, nu e în capabilities
  });
  const ready = plan("pro");
  ready.meta = { ...ready.meta, capabilities: { ownStorefront: true } };
  assert.equal((await rights([sub(ready)])).canPublishOwnStore, true);
  assert.equal((await rights([sub("basic")])).canPublishOwnStore, false);
  assert.equal((await rights([sub(ready, { endAt: days(-1) })])).canPublishOwnStore, false);
  const white = plan("business");
  white.meta = { ...white.meta, capabilities: { whiteLabel: true } };
  assert.equal((await rights([sub(white)])).canRemovePlatformCredit, true);
  assert.equal((await rights([sub(white, { endAt: days(-1) })])).canRemovePlatformCredit, false, "abonament expirat");
  assert.equal((await rights([sub("business")])).canRemovePlatformCredit, false, "Business fără capabilitate activată");
});
