// Pregătește Stripe TEST pentru abonamentele Pro / Business: produse, prețuri lunare și anuale,
// cuponul ofertei de lansare, configurația portalului pentru schimbarea cardului. Refuză orice cheie care nu e de test.
//
//   node src/scripts/stripeSubscriptionSetup.mjs             simulare
//   node src/scripts/stripeSubscriptionSetup.mjs --apply     creează ce lipsește în Stripe TEST
//   ... --apply --write-db                                   scrie și identificatorii în SubscriptionPlan
//
// Idempotent: produsele au id fix, prețurile au lookup_key. Prețurile vechi nu sunt atinse.

import "dotenv/config";
import { LAUNCH_OFFER, SUBSCRIPTION_PLAN_DEFINITIONS, stripeProductFor } from "../config/subscriptionPlans.js";

if (!String(process.env.STRIPE_SECRET_KEY || "").startsWith("sk_test_") || process.env.NODE_ENV === "production") {
  console.error("Oprit: scriptul rulează doar cu o cheie Stripe de TEST, în afara producției.");
  process.exit(1);
}

const { stripe } = await import("../lib/stripe.js");
const { PORTAL_CONFIG_KEY } = await import("../payments/stripe.subscriptions.js");

const apply = process.argv.includes("--apply");
const writeDb = apply && process.argv.includes("--write-db");
const log = (text) => console.log(`${apply ? "" : "[simulare] "}${text}`);

async function ensureProduct(plan, interval) {
  const id = stripeProductFor(`artfest_${plan.code}_${plan.meta.termsVersion}`, interval);
  const existing = await stripe.products.retrieve(id).catch((error) => {
    if (error.code === "resource_missing") return null;
    throw error;
  });
  if (!existing && apply) await stripe.products.create({ id, name: `Artfest ${plan.name}`, metadata: { planCode: plan.code } });
  log(`produs ${id}: ${existing ? "există" : "de creat"}`);
  return id;
}

async function ensurePrice(plan, product, interval, amount) {
  const lookupKey = `${product}_${interval}`;
  const { data } = await stripe.prices.list({ lookup_keys: [lookupKey], active: true });
  let price = data[0];
  if (price && (price.unit_amount !== amount || price.currency !== "ron" || price.recurring?.interval !== interval)) {
    throw new Error(`Prețul ${lookupKey} există cu altă valoare. Nu s-a modificat nimic.`);
  }
  log(`preț ${lookupKey} (${amount / 100} lei): ${price ? "există" : "de creat"}`);
  if (!price && apply) {
    price = await stripe.prices.create({
      product,
      currency: "ron",
      unit_amount: amount,
      recurring: { interval },
      lookup_key: lookupKey,
      metadata: { planCode: plan.code },
    });
  }
  return price?.id ?? null;
}

async function ensureLaunchCoupon(product, regularCents) {
  const { stripeCouponId: id, priceCents, months, name } = LAUNCH_OFFER;
  const terms = { amount_off: regularCents - priceCents, currency: "ron", duration: "repeating", duration_in_months: months };
  const existing = await stripe.coupons.retrieve(id, { expand: ["applies_to"] }).catch((error) => {
    if (error.code === "resource_missing") return null;
    throw error;
  });
  log(`cupon ${id}: ${existing ? "există" : "de creat"}`);
  if (existing) {
    const same = Object.entries(terms).every(([key, value]) => existing[key] === value);
    if (!same || existing.applies_to?.products?.join() !== product) throw new Error(`Cuponul ${id} există cu alți termeni. Nu s-a modificat nimic.`);
  } else if (apply) {
    await stripe.coupons.create({ id, name, ...terms, applies_to: { products: [product] } });
  }
}

async function ensurePortal() {
  const { data } = await stripe.billingPortal.configurations.list({ active: true, limit: 100 });
  const existing = data.find((c) => c.metadata?.artfest === PORTAL_CONFIG_KEY);
  log(`portal schimbare card: ${existing ? "există" : "de creat"}`);
  if (existing || !apply) return;
  await stripe.billingPortal.configurations.create({
    // doar cardul: planul și anularea se gestionează în Artfest
    features: { payment_method_update: { enabled: true } },
    business_profile: { headline: "Artfest - metoda de plată" },
    metadata: { artfest: PORTAL_CONFIG_KEY },
  });
}

const ids = {};
for (const plan of SUBSCRIPTION_PLAN_DEFINITIONS.filter((p) => p.priceCents > 0)) {
  const [monthly, yearly] = [await ensureProduct(plan, "month"), await ensureProduct(plan, "year")];
  ids[plan.code] = {
    stripeProductId: monthly,
    stripePriceMonthId: await ensurePrice(plan, monthly, "month", plan.meta.pricing.monthPriceCents),
    stripePriceYearId: await ensurePrice(plan, yearly, "year", plan.meta.pricing.yearPriceCents),
  };
  if (plan.code === LAUNCH_OFFER.planCode) await ensureLaunchCoupon(monthly, plan.meta.pricing.monthPriceCents);
}
await ensurePortal();
if (apply) console.table(ids);

if (writeDb) {
  const { prisma } = await import("../db.js");
  console.log(`Baza de date: ${new URL(process.env.DATABASE_URL).hostname}`);
  for (const [code, data] of Object.entries(ids)) {
    const { termsVersion } = SUBSCRIPTION_PLAN_DEFINITIONS.find((p) => p.code === code).meta;
    const row = await prisma.subscriptionPlan.findUnique({ where: { code } });
    // un plan cu termeni vechi nu primește prețurile noi
    if (row?.meta?.termsVersion !== termsVersion) throw new Error(`Planul ${code} din baza de date nu are termenii ${termsVersion}.`);
    await prisma.subscriptionPlan.update({ where: { id: row.id }, data });
    console.log(`${code}: identificatori Stripe scriși (planul rămâne ${row.isActive ? "activ" : "inactiv"})`);
  }
  await prisma.$disconnect();
}
