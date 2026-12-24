// Rulare: npm run test:subscription-plans (fără bază de date, fără rețea)
import { test } from "node:test";
import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";

import { seedSubscriptionPlans, extendBasicSubscriptions } from "./seed-subscription-plans.mjs";
import { assertTarget } from "./seed-subscription-plans.run.mjs";
import {
  PLAN_COMMISSIONS,
  SUBSCRIPTION_PLAN_DEFINITIONS,
  storeLimitForPlan,
} from "../src/config/subscriptionPlans.js";
import { classifyShipmentCommissionItems } from "../src/services/shipmentCommissionGroups.js";
import { computeGroupedCommissionBreakdown } from "../src/services/commissionCalc.js";

const definition = (code) => SUBSCRIPTION_PLAN_DEFINITIONS.find((p) => p.code === code);
const quiet = { log: () => {} };

// Doar subscriptionPlan: orice acces la VendorSubscription din seed ar arunca eroare.
function fakeDb(rows = []) {
  const plans = structuredClone(rows);
  let writes = 0;
  const db = {
    plans,
    get writes() { return writes; },
    byCode: (code) => plans.find((p) => p.code === code),
    subscriptionPlan: {
      findUnique: async ({ where }) => structuredClone(plans.find((p) => p.code === where.code) ?? null),
      create: async ({ data }) => {
        assert.ok(!plans.some((p) => p.code === data.code), "cod duplicat");
        writes += 1;
        plans.push({ id: `new-${data.code}-${writes}`, stripeProductId: null, stripePriceMonthId: null, stripePriceYearId: null, ...structuredClone(data) });
      },
      update: async ({ where, data }) => {
        writes += 1;
        Object.assign(plans.find((p) => p.id === where.id), structuredClone(data));
      },
    },
    $transaction: (fn) => fn(db),
  };
  return db;
}

const oldPaid = (code, priceCents, commissionBps) => ({
  id: `old-${code}`, code, name: code, priceCents, currency: "RON", interval: "month", commissionBps,
  maxProducts: null, features: ["vechi"], entitlements: { chat: true }, meta: { commissions: { productsBps: commissionBps } },
  isActive: false, popular: false, trialDays: null,
  stripeProductId: `prod_${code}`, stripePriceMonthId: `price_m_${code}`, stripePriceYearId: `price_y_${code}`,
});
const currentDb = () => fakeDb([{ id: "old-basic", ...definition("basic") }, oldPaid("pro", 5900, 800), oldPaid("premium", 14900, 500)]);

test("de la planurile vechi: Pro vechi arhivat cu termenii și Stripe-ul lui, Pro și Business noi", async () => {
  const db = currentDb();
  const premiumBefore = structuredClone(db.byCode("premium"));
  const basicBefore = structuredClone(db.byCode("basic"));
  await seedSubscriptionPlans(db, quiet);

  assert.deepEqual(db.plans.map((p) => p.code).sort(), ["basic", "business", "premium", "pro", "pro_legacy_5900"]);
  assert.deepEqual(db.byCode("pro_legacy_5900"), { ...oldPaid("pro", 5900, 800), code: "pro_legacy_5900" });
  assert.deepEqual(db.byCode("premium"), premiumBefore);
  assert.deepEqual(db.byCode("basic"), basicBefore);

  for (const [code, month, year, bps] of [["pro", 14900, 149000, 500], ["business", 29900, 299000, 300]]) {
    const plan = db.byCode(code);
    assert.deepEqual([plan.priceCents, plan.meta.pricing.yearPriceCents, plan.commissionBps, plan.isActive], [month, year, bps, false]);
    assert.deepEqual([plan.stripeProductId, plan.stripePriceMonthId, plan.stripePriceYearId], [null, null, null]);
  }
});

test("idempotent: a doua rulare nu scrie nimic; simularea nu scrie niciodată", async () => {
  const db = currentDb();
  await seedSubscriptionPlans(db, { ...quiet, dryRun: true });
  assert.equal(db.writes, 0);
  await seedSubscriptionPlans(db, quiet);
  const [writes, snapshot] = [db.writes, structuredClone(db.plans)];
  const actions = await seedSubscriptionPlans(db, quiet);
  assert.ok(actions.every((a) => a.action === "unchanged"));
  assert.equal(db.writes, writes);
  assert.deepEqual(db.plans, snapshot);
});

test("un plan lansat rămâne activ și își păstrează Stripe la o nouă rulare", async () => {
  const db = currentDb();
  await seedSubscriptionPlans(db, quiet);
  Object.assign(db.byCode("pro"), { isActive: true, stripePriceMonthId: "price_nou", features: ["text vechi"] });
  await seedSubscriptionPlans(db, quiet);
  assert.equal(db.byCode("pro").isActive, true);
  assert.equal(db.byCode("pro").stripePriceMonthId, "price_nou");
  assert.deepEqual(db.byCode("pro").features, definition("pro").features);
});

test("codul de arhivă ocupat primește sufix; termenii Basic diferiți opresc seed-ul", async () => {
  const db = fakeDb([{ id: "b", ...definition("basic") }, oldPaid("pro", 5900, 800), { ...oldPaid("pro_legacy_5900", 5900, 800) }]);
  await seedSubscriptionPlans(db, quiet);
  assert.ok(db.byCode("pro_legacy_5900_2"));

  const changed = fakeDb([{ id: "b", ...definition("basic"), commissionBps: 1000 }, oldPaid("pro", 5900, 800)]);
  await assert.rejects(seedSubscriptionPlans(changed, quiet), /Basic/);
  assert.equal(changed.writes, 0);
});

test("planurile plătite moștenesc Basic; beneficiile neimplementate nu dau drepturi", () => {
  const basic = definition("basic");
  for (const code of ["pro", "business"]) {
    const plan = definition(code);
    for (const key of ["features", "entitlements", "maxProducts"]) assert.deepEqual(plan[key], basic[key]);
    for (const key of ["limits", "capabilities"]) assert.deepEqual(plan.meta[key], basic.meta[key]);
    assert.ok(Object.values(plan.meta.plannedBenefits).every((b) => b.enabled === false));
    assert.equal(plan.meta.plannedBenefits.domain.quantity, 1);
    assert.equal(plan.trialDays, null);
  }
});

test("definițiile folosesc doar câmpuri din schema Prisma", () => {
  const fields = new Set(Prisma.dmmf.datamodel.models.find((m) => m.name === "SubscriptionPlan").fields.map((f) => f.name));
  for (const plan of SUBSCRIPTION_PLAN_DEFINITIONS) for (const key of Object.keys(plan)) assert.ok(fields.has(key), key);
});

test("limita de magazine: -1 = nelimitat", () => {
  for (const plan of SUBSCRIPTION_PLAN_DEFINITIONS) assert.equal(storeLimitForPlan(plan), null);
  assert.equal(storeLimitForPlan({ meta: { limits: { stores: 2 } } }), 2);
  assert.equal(storeLimitForPlan({ maxStores: 3 }), 3);
  assert.equal(storeLimitForPlan(null), 1);
});

test("comisioane: 0% pentru comenzi proprii rămâne 0, iar checkout-ul actual rămâne pe 5%", () => {
  assert.equal(PLAN_COMMISSIONS.basic.ownOrdersBps, 500);
  const commission = (baseCommissionBps, ownBps) => {
    const items = [{ productId: "p", price: 100, qty: 1 }];
    const groups = classifyShipmentCommissionItems({ shipment: { vendorReferralCommissionOverrideBps: ownBps }, items, baseCommissionBps });
    return computeGroupedCommissionBreakdown(
      groups.map((g) => ({ ...g, itemsOriginalGross: g.items.length * 100, itemsAfterDiscountGross: g.items.length * 100, platformDiscountAmount: 0 }))
    );
  };
  for (const [code, artfest, own] of [["basic", 12, 5], ["pro", 5, 0], ["business", 3, 0]]) {
    const { artfestOrdersBps, ownOrdersBps } = PLAN_COMMISSIONS[code];
    assert.equal(commission(artfestOrdersBps, null).platformNet, artfest);
    const ownSale = commission(artfestOrdersBps, ownOrdersBps);
    assert.equal(ownSale.platformNet, own);
    assert.equal(ownSale.commissionBps, ownOrdersBps);
  }
});

test("prelungirea Basic: implicit doar numără; aplicată schimbă numai endAt", async () => {
  const calls = [];
  const db = { vendorSubscription: { count: async () => 4, updateMany: async (args) => (calls.push(args), { count: 4 }) } };
  const now = new Date("2026-12-07T00:00:00Z");
  assert.equal(await extendBasicSubscriptions(db, { now }), 4);
  assert.equal(calls.length, 0);
  await extendBasicSubscriptions(db, { now, dryRun: false });
  assert.deepEqual(Object.keys(calls[0].data), ["endAt"]);
  assert.equal(calls[0].data.endAt.getUTCFullYear(), 2036);
  assert.deepEqual([calls[0].where.plan.code, calls[0].where.status, calls[0].where.stripeSubscriptionId], ["basic", "active", null]);
});

test("runner: refuză fără endpointul exact sau cu baze diferite", () => {
  const databaseUrl = "postgresql://u:p@ep-dev-1-pooler.x.neon.tech/db";
  const directUrl = "postgresql://u:p@ep-dev-1.x.neon.tech/db";
  assert.doesNotThrow(() => assertTarget({ databaseUrl, directUrl, endpoint: "ep-dev-1" }));
  assert.throws(() => assertTarget({ databaseUrl, directUrl }));
  assert.throws(() => assertTarget({ databaseUrl, directUrl, endpoint: "ep-prod" }));
  assert.throws(() => assertTarget({ databaseUrl, directUrl: "postgresql://u:p@ep-alt.x.neon.tech/db", endpoint: "ep-dev-1" }), /diferite/);
});
