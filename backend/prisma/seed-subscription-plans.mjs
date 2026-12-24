// prisma/seed-subscription-plans.mjs
//
// Scrie în SubscriptionPlan definițiile din src/config/subscriptionPlans.js.
//
// NU atinge niciodată VendorSubscription (plan, status, expirare) și nici planul
// istoric „premium”. Identificatorii Stripe nu sunt scriși aici: rândurile
// existente și-i păstrează, planurile noi pornesc fără ei.
//
// Versionare: dacă termenii unui plan plătit diferă de cei din DB, rândul vechi
// primește codul `<cod>_legacy_<preț>` (același id, deci abonamentele istorice își
// păstrează termenii și prețurile Stripe) și se creează un rând nou, inactiv.
//
// Idempotent: a doua rulare nu scrie nimic.
// Rulare dedicată: npm run seed:subscription-plans (vezi fișierul .run.mjs).

import { isDeepStrictEqual } from "node:util";
import { SUBSCRIPTION_PLAN_DEFINITIONS } from "../src/config/subscriptionPlans.js";

// conținutul sincronizat pe un plan existent cu aceiași termeni
const SYNCED_FIELDS = ["name", "maxProducts", "features", "entitlements", "meta"];

/*
 * Data de intrare în vigoare a politicii de comision (meta.commissionPolicy pe planul Basic) e scrisă
 * DOAR de scripts/commissionPolicyActivation.mjs, nu vine din configurație: seed-ul o păstrează
 * neschimbată (nici nu o adaugă, nici nu o șterge).
 */
const desiredValue = (field, existing, definition) =>
  field === "meta" && existing.meta?.commissionPolicy !== undefined
    ? { ...(definition.meta || {}), commissionPolicy: existing.meta.commissionPolicy }
    : definition[field];

const termsOf = (plan) => ({
  priceCents: plan.priceCents,
  currency: plan.currency,
  interval: plan.interval,
  commissionBps: plan.commissionBps,
});

const paidTermsOf = (plan) => ({
  ...termsOf(plan),
  termsVersion: plan.meta?.termsVersion ?? null,
  yearPriceCents: plan.meta?.pricing?.yearPriceCents ?? null,
  ownOrdersBps: plan.meta?.commissions?.ownOrdersBps ?? null,
});

async function freeLegacyCode(db, plan) {
  const base = `${plan.code}_legacy_${plan.priceCents}`;
  for (let i = 1; ; i += 1) {
    const code = i === 1 ? base : `${base}_${i}`;
    if (!(await db.subscriptionPlan.findUnique({ where: { code }, select: { id: true } }))) return code;
  }
}

async function syncPlan(db, definition, dryRun) {
  const { code } = definition;
  const existing = await db.subscriptionPlan.findUnique({ where: { code } });

  if (!existing) {
    if (!dryRun) await db.subscriptionPlan.create({ data: definition });
    return [{ code, action: "created" }];
  }

  const isBasic = code === "basic";
  const terms = isBasic ? termsOf : paidTermsOf;

  if (!isDeepStrictEqual(terms(existing), terms(definition))) {
    // toți vânzătorii sunt pe Basic: termenii lui nu se schimbă printr-un seed
    if (isBasic) {
      throw new Error("Termenii planului Basic din baza de date diferă de configurație. Nu s-a modificat nimic.");
    }
    const legacyCode = await freeLegacyCode(db, existing);
    if (!dryRun) {
      await db.subscriptionPlan.update({ where: { id: existing.id }, data: { code: legacyCode, isActive: false } });
      await db.subscriptionPlan.create({ data: definition });
    }
    return [{ code, action: "archived", legacyCode }, { code, action: "created" }];
  }

  const data = {};
  for (const field of SYNCED_FIELDS) {
    const desired = desiredValue(field, existing, definition);
    if (!isDeepStrictEqual(existing[field], desired)) data[field] = desired;
  }
  if (isBasic && existing.isActive !== true) data.isActive = true;

  const fields = Object.keys(data);
  if (!fields.length) return [{ code, action: "unchanged" }];
  if (!dryRun) await db.subscriptionPlan.update({ where: { id: existing.id }, data });
  return [{ code, action: "updated", fields }];
}

export async function seedSubscriptionPlans(prisma, { dryRun = false, log = console.log } = {}) {
  const actions = await prisma.$transaction(
    async (tx) => {
      const result = [];
      for (const definition of SUBSCRIPTION_PLAN_DEFINITIONS) {
        result.push(...(await syncPlan(tx, definition, dryRun)));
      }
      return result;
    },
    { maxWait: 10_000, timeout: 30_000 }
  );

  for (const { code, action, legacyCode, fields } of actions) {
    const detail = legacyCode ? ` -> ${legacyCode}` : fields ? ` (${fields.join(", ")})` : "";
    log(`${dryRun ? "[simulare] " : ""}${code}: ${action}${detail}`);
  }
  return actions;
}

/*
 * Înlocuitorul sigur al vechii prelungiri automate. Nu rulează cu seed-ul, doar
 * explicit (--extend-basic). Prelungește exclusiv endAt la abonamentele Basic
 * active, fără Stripe, care expiră în mai puțin de un an; statusurile rămân neatinse.
 */
export async function extendBasicSubscriptions(prisma, { dryRun = true, now = new Date() } = {}) {
  const yearsFromNow = (years) => {
    const date = new Date(now);
    date.setFullYear(date.getFullYear() + years);
    return date;
  };
  const where = {
    plan: { code: "basic" },
    status: "active",
    stripeSubscriptionId: null,
    endAt: { lt: yearsFromNow(1) },
  };
  if (dryRun) return prisma.vendorSubscription.count({ where });
  const { count } = await prisma.vendorSubscription.updateMany({ where, data: { endAt: yearsFromNow(10) } });
  return count;
}
