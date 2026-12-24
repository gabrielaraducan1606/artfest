// src/payments/stripe.subscriptions.js
//
// Acțiunile vânzătorului asupra abonamentului: cumpărare, schimbare, anulare, reactivare, card.
// Fiecare acțiune modifică întâi Stripe, apoi sincronizează rândul local din Stripe
// (stripeSubscriptionSync.js). Nimic nu se activează din browser sau la întoarcerea din Checkout.

import { prisma } from "../db.js";
import { stripe as defaultStripe } from "../lib/stripe.js";
import { invoicingEnabled } from "../config/subscriptionInvoicing.js";
import { testPurchaseEnabled } from "../config/localStripeTest.js";
import { LAUNCH_OFFER, stripeProductFor } from "../config/subscriptionPlans.js";
import { getEffectivePlan, graceEndsAt, isInGrace, planRights } from "../services/effectivePlan.js";
import {
  getOfferForVendor,
  isOfferChoice,
  isOfferFull,
  isOfferOpen,
  loadOffer,
  offerPriceAt,
  releaseOffer,
  reserveOffer,
  staleReservations,
} from "../services/launchOffer.js";
import { getBillingDetails } from "../services/subscriptionBillingDetails.js";
import { fiscalStatusByPayment, missingInvoiceRequests } from "../services/subscriptionInvoices.js";
import {
  GRACE_EXPIRED_COMMENT,
  SUBSCRIPTION_METADATA_KIND,
  currentItem,
  idOf,
  syncCheckoutSession,
  syncStripeSubscription,
  voidOpenInvoices,
} from "./stripeSubscriptionSync.js";

const APP_ORIGIN = process.env.APP_ORIGIN || process.env.FRONTEND_URL || "http://localhost:5173";
const SETTINGS_URL = `${APP_ORIGIN}/setari?tab=subscription`;

const PAID_PLAN_CODES = ["pro", "business"];
const LIVE_STATUSES = ["active", "canceled_at_period_end", "past_due"];
const CHECKOUT_MINUTES = 31; // minimul Stripe e 30
const PREVIEW_VALID_SECONDS = 15 * 60;
export const PORTAL_CONFIG_KEY = "artfest_vendor_subscriptions";

const MESSAGES = {
  basic_activation_failed: "Planul Basic gratuit nu a putut fi activat.",
  plan_not_found: "Planul ales nu există.",
  plan_inactive: "Planul ales nu este disponibil momentan.",
  plan_not_configured: "Planul ales nu este configurat pentru plată.",
  price_changed: "Prețul afișat nu mai este disponibil (oferta s-a încheiat sau locurile s-au ocupat). Verifică prețul actual înainte de plată.",
  billing_details_incomplete: "Completează datele de facturare în Setări → Date facturare înainte de plată.",
  vendor_not_found: "Profilul de vânzător nu a fost găsit.",
  already_subscribed: "Ai deja un abonament plătit. Îl poți schimba din „Abonament și plăți”.",
  checkout_in_progress: "O plată este deja în curs de pregătire. Încearcă din nou într-un minut.",
  no_paid_subscription: "Nu ai un abonament plătit activ.",
  same_plan: "Ai deja acest plan, cu aceeași perioadă de plată.",
  reactivate_first: "Abonamentul este anulat la finalul perioadei. Reactivează-l înainte de a-l schimba.",
  renewal_unpaid: "Ultima reînnoire nu este plătită. Achită factura sau schimbă cardul, apoi încearcă din nou.",
  change_pending_payment: "Ai deja o schimbare care așteaptă plata.",
  preview_expired: "Suma afișată a expirat. Verifică din nou costul schimbării.",
  not_canceled: "Abonamentul nu este anulat.",
  no_scheduled_change: "Nu există nicio schimbare programată.",
  no_customer: "Nu există încă plăți prin Stripe pentru acest cont.",
  invoicing_off: "Datele de facturare pentru abonamente nu sunt necesare momentan.",
  portal_not_configured: "Schimbarea cardului nu este disponibilă momentan.",
};

export class SubscriptionError extends Error {
  constructor(code, status = 409, extra = {}) {
    super(MESSAGES[code] || code);
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

/*
 * Cumpărarea cere planul activ comercial, jobul care oprește în Stripe abonamentele cu grația
 * depășită și evidența facturilor fiscale pornită. Excepție doar pentru testare: cheie Stripe de test, în afara producției -
 * explicit (SUBSCRIPTIONS_TEST_PURCHASE=true) sau implicit într-un mediu local DEV verificat (config/localStripeTest.js).
 */
export function canPurchase(plan, env = process.env) {
  if (!plan || !PAID_PLAN_CODES.includes(plan.code)) return false;
  if (plan.isActive) return env.SUBSCRIPTION_MAINTENANCE_ENABLED === "true" && invoicingEnabled(env);
  return testPurchaseEnabled(env);
}

const planAmount = (plan, period) =>
  period === "year" ? plan.meta?.pricing?.yearPriceCents : plan.meta?.pricing?.monthPriceCents;

/** Prețul Stripe al planului, verificat: un identificator vechi sau greșit oprește plata. */
async function resolvePrice({ db, stripe, planCode, period }) {
  const plan = await db.subscriptionPlan.findUnique({ where: { code: planCode } });
  if (!plan) throw new SubscriptionError("plan_not_found", 404);
  if (!canPurchase(plan)) throw new SubscriptionError("plan_inactive");

  const priceId = period === "year" ? plan.stripePriceYearId : plan.stripePriceMonthId;
  const price = priceId ? await stripe.prices.retrieve(priceId) : null;
  const matches =
    price?.active &&
    // suma nu ajunge: vechiul Premium are aceleași prețuri ca Pro
    idOf(price.product) === stripeProductFor(plan.stripeProductId, period) &&
    price.unit_amount === planAmount(plan, period) &&
    price.currency === plan.currency.toLowerCase() &&
    price.recurring?.interval === period &&
    (price.recurring.interval_count ?? 1) === 1;

  if (!matches) {
    console.error("[subscriptions] prețul Stripe lipsește sau diferă de plan", { planCode, period });
    throw new SubscriptionError("plan_not_configured");
  }
  return { plan, priceId };
}

/** Cuponul ofertei, verificat ca și prețul: cu alți termeni decât cei afișați, plata nu pornește. */
async function assertOfferCoupon(stripe, plan) {
  const coupon = await stripe.coupons.retrieve(LAUNCH_OFFER.stripeCouponId, { expand: ["applies_to"] });
  const matches =
    coupon.valid &&
    coupon.amount_off === planAmount(plan, LAUNCH_OFFER.period) - LAUNCH_OFFER.priceCents &&
    coupon.currency === plan.currency.toLowerCase() &&
    coupon.duration === "repeating" &&
    coupon.duration_in_months === LAUNCH_OFFER.months &&
    coupon.applies_to?.products?.join() === plan.stripeProductId;
  if (!matches) {
    console.error("[subscriptions] cuponul ofertei diferă de configurație", { coupon: coupon.id });
    throw new SubscriptionError("plan_not_configured");
  }
}

const findLiveRow = (db, vendorId) =>
  db.vendorSubscription.findFirst({
    where: { vendorId, stripeSubscriptionId: { not: null }, status: { in: LIVE_STATUSES } },
    include: { plan: true },
    orderBy: [{ startAt: "desc" }, { createdAt: "desc" }],
  });

const stripeEnded = (row) => row?.meta?.stripeStatus === "canceled";

const customerIdOf = async (db, vendorId) =>
  (
    await db.vendorSubscription.findFirst({
      where: { vendorId, stripeCustomerId: { not: null } },
      orderBy: { createdAt: "desc" },
      select: { stripeCustomerId: true },
    })
  )?.stripeCustomerId || null;

/* ===================== Cumpărare ===================== */

// un singur checkout deschis per vânzător: două plăți paralele ar crea două abonamente
async function openPendingRow({ db, vendorId, plan, period, customerId, tryOffer, expectedPriceCents, now }) {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`subscription-checkout:${vendorId}`}))`;

    const open = await tx.vendorSubscription.findMany({ where: { vendorId, status: "pending", stripeSubscriptionId: null } });
    const starting = open.find((r) => !r.stripeCheckoutSessionId && now - new Date(r.createdAt) < 60_000);
    if (starting) throw new SubscriptionError("checkout_in_progress");

    const pending = await tx.vendorSubscription.create({
      data: {
        vendorId,
        planId: plan.id,
        status: "pending",
        startAt: now,
        endAt: new Date(now.getTime() + CHECKOUT_MINUTES * 60_000),
        stripeCustomerId: customerId,
        meta: { createdBy: "stripe_checkout", planCode: plan.code, period },
      },
    });

    const withOffer = tryOffer && (await reserveOffer(tx, { vendorId, vendorSubscriptionId: pending.id, now }));
    const priceCents = withOffer ? LAUNCH_OFFER.priceCents : planAmount(plan, period);
    // niciodată mai mult decât a văzut vânzătorul; eroarea anulează și rezervarea
    if (expectedPriceCents && priceCents > expectedPriceCents) throw new SubscriptionError("price_changed");
    return { pending, previous: open, withOffer };
  });
}

/*
 * Un singur abonament Stripe încasabil per vânzător. Unul deja oprit de Stripe (grație în curs)
 * nu blochează cumpărarea, iar unul cu grația depășită se oprește întâi.
 */
async function assertCanBuy({ db, stripe, vendorId, now }) {
  const found = await findLiveRow(db, vendorId);
  if (!found) return;
  const row = await syncStripeSubscription(found.stripeSubscriptionId, { db, stripe, now });
  if (!LIVE_STATUSES.includes(row.status) || stripeEnded(row)) return;
  if (row.status !== "canceled_at_period_end" && graceEndsAt(row) <= now) {
    await endStripeSubscription({ subscriptionId: row.stripeSubscriptionId, comment: GRACE_EXPIRED_COMMENT, db, stripe, now });
    return;
  }
  throw new SubscriptionError("already_subscribed");
}

async function closeCheckout({ db, stripe, row }) {
  if (!row.stripeCheckoutSessionId) {
    await db.vendorSubscription.updateMany({ where: { id: row.id, status: "pending" }, data: { status: "expired" } });
    return null;
  }
  let session = await stripe.checkout.sessions.retrieve(row.stripeCheckoutSessionId);
  if (session.status === "open") {
    try {
      session = await stripe.checkout.sessions.expire(session.id);
    } catch {
      session = await stripe.checkout.sessions.retrieve(session.id); // plătită chiar acum
    }
  }
  return syncCheckoutSession(session, { db, stripe });
}

/** Rezervările depășite se verifică la Stripe: plătite -> loc folosit, închise -> loc eliberat. */
async function settleStaleReservations({ db, stripe, now }) {
  for (const row of await staleReservations(db, now)) {
    if (row.stripeSubscriptionId) await syncStripeSubscription(row.stripeSubscriptionId, { db, stripe, now });
    else {
      await closeCheckout({ db, stripe, row });
      if (!row.stripeCheckoutSessionId) await releaseOffer(db, row.id, now); // linkul de plată nu a ajuns la vânzător
    }
  }
}

export async function createSubscriptionCheckoutSession({
  vendorId,
  userId,
  planCode,
  period,
  expectedPriceCents,
  db = prisma,
  stripe = defaultStripe,
  now = new Date(),
}) {
  const { plan, priceId } = await resolvePrice({ db, stripe, planCode, period });
  await assertCanBuy({ db, stripe, vendorId, now });
  // achiziție nouă: datele de facturare din Setări trebuie să fie complete (inclusiv județ și localitate);
  // schimbările de plan și reînnoirile nu trec pe aici
  const { missing } = await getBillingDetails({ db, vendorId });
  if (missing.length) throw new SubscriptionError("billing_details_incomplete", 409, { missing });

  const offer = isOfferChoice(planCode, period) ? await loadOffer(db) : null;
  const tryOffer = isOfferOpen(offer, now);
  if (tryOffer) {
    await assertOfferCoupon(stripe, plan);
    if (await isOfferFull(db, offer, vendorId)) await settleStaleReservations({ db, stripe, now });
  }

  const vendor = await db.vendor.findUnique({ where: { id: vendorId }, include: { user: { select: { email: true } } } });
  if (!vendor) throw new SubscriptionError("vendor_not_found", 404);

  let customerId = await customerIdOf(db, vendorId);
  if (!customerId) {
    const customer = await stripe.customers.create(
      { email: vendor.email || vendor.user?.email || undefined, name: vendor.displayName || undefined, metadata: { vendorId } },
      { idempotencyKey: `vendor-subscription-customer-${vendorId}` }
    );
    customerId = customer.id;
  }

  const { pending, previous, withOffer } = await openPendingRow({
    db,
    vendorId,
    plan,
    period,
    customerId,
    tryOffer,
    expectedPriceCents,
    now,
  });

  try {
    for (const row of previous) await closeCheckout({ db, stripe, row });

    // abonament plătit, dar al cărui webhook nu a ajuns încă
    const { data: existing } = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 20 });
    for (const sub of existing) {
      if (["canceled", "incomplete_expired"].includes(sub.status)) continue;
      if (sub.status === "incomplete") await stripe.subscriptions.cancel(sub.id); // prima plată neterminată
      await syncStripeSubscription(sub.id, { db, stripe });
    }
    await assertCanBuy({ db, stripe, vendorId, now });

    const metadata = {
      kind: SUBSCRIPTION_METADATA_KIND,
      vendorId,
      userId: String(userId || ""),
      pendingVendorSubscriptionId: pending.id,
      ...(withOffer ? { offerCode: LAUNCH_OFFER.code } : {}),
    };
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer: customerId,
      line_items: [{ price: priceId, quantity: 1 }],
      payment_method_types: ["card"],
      payment_method_collection: "always",
      ...(withOffer ? { discounts: [{ coupon: LAUNCH_OFFER.stripeCouponId }] } : { allow_promotion_codes: false }),
      locale: "ro",
      expires_at: Math.floor(now.getTime() / 1000) + CHECKOUT_MINUTES * 60,
      subscription_data: { metadata }, // fără trial
      metadata,
      success_url: `${SETTINGS_URL}&subscription=success`,
      cancel_url: `${SETTINGS_URL}&subscription=cancelled`,
    });

    await db.vendorSubscription.update({ where: { id: pending.id }, data: { stripeCheckoutSessionId: session.id } });
    return { url: session.url };
  } catch (error) {
    await db.vendorSubscription.updateMany({
      where: { id: pending.id, status: "pending", stripeSubscriptionId: null },
      data: { status: "expired" },
    });
    await releaseOffer(db, pending.id, now);
    throw error;
  }
}

/** Verificare la cerere, pe server, pentru rândurile proprii (webhook întârziat sau pierdut). */
export async function refreshVendorSubscription({ vendorId, db = prisma, stripe = defaultStripe }) {
  const rows = await db.vendorSubscription.findMany({
    where: { vendorId, status: { in: ["pending", ...LIVE_STATUSES] } },
    orderBy: { createdAt: "desc" },
    take: 5,
  });
  for (const row of rows) {
    if (row.stripeSubscriptionId) await syncStripeSubscription(row.stripeSubscriptionId, { db, stripe });
    else if (row.stripeCheckoutSessionId) {
      await syncCheckoutSession(await stripe.checkout.sessions.retrieve(row.stripeCheckoutSessionId), { db, stripe });
    }
  }
}

/* ===================== Schimbare plan / perioadă ===================== */

async function loadLive({ db, stripe, vendorId, now }) {
  const found = await findLiveRow(db, vendorId);
  const row = found && (await syncStripeSubscription(found.stripeSubscriptionId, { db, stripe, now }));
  if (!row || !LIVE_STATUSES.includes(row.status) || stripeEnded(row)) throw new SubscriptionError("no_paid_subscription");
  const sub = await stripe.subscriptions.retrieve(row.stripeSubscriptionId, { expand: ["latest_invoice"] });
  return { row, sub };
}

/*
 * Imediat (cu plata diferenței) doar dacă planul nu scade și perioada nu se scurtează.
 * Orice altceva se aplică la finalul perioadei deja plătite, fără rambursări.
 */
export function changeMode({ currentPriceCents, currentPeriod, targetPriceCents, targetPeriod }) {
  const samePlan = currentPriceCents === targetPriceCents;
  if (samePlan && currentPeriod === targetPeriod) return "same";
  const shorter = currentPeriod === "year" && targetPeriod === "month";
  return targetPriceCents >= currentPriceCents && !shorter ? "now" : "period_end";
}

async function prepareChange({ vendorId, planCode, period, db, stripe, now }) {
  const target = await resolvePrice({ db, stripe, planCode, period });
  const { row, sub } = await loadLive({ db, stripe, vendorId, now });

  if (row.status === "canceled_at_period_end") throw new SubscriptionError("reactivate_first");
  if (row.status === "past_due" || new Date(row.endAt) <= now) {
    throw new SubscriptionError("renewal_unpaid", 409, { payUrl: row.meta?.openInvoice?.url || null });
  }
  if (sub.pending_update) {
    throw new SubscriptionError("change_pending_payment", 409, { payUrl: row.meta?.openInvoice?.url || null });
  }

  const item = currentItem(sub);
  const mode =
    item.price.id === target.priceId
      ? "same"
      : changeMode({
          currentPriceCents: row.plan.priceCents,
          currentPeriod: item.price.recurring.interval,
          targetPriceCents: target.plan.priceCents,
          targetPeriod: period,
        });
  if (mode === "same") throw new SubscriptionError("same_plan");
  return { ...target, row, sub, item, mode };
}

export async function previewSubscriptionChange({ vendorId, planCode, period, db = prisma, stripe = defaultStripe, now = new Date() }) {
  const { plan, priceId, row, sub, item, mode } = await prepareChange({ vendorId, planCode, period, db, stripe, now });
  const base = {
    mode,
    planCode,
    planName: plan.name,
    period,
    priceCents: offerPriceAt(row.meta?.offer, planCode, period, mode === "now" ? now : row.endAt) ?? planAmount(plan, period),
    currency: plan.currency,
  };
  if (mode === "period_end") return { ...base, amountDueCents: 0, effectiveAt: row.endAt };

  const prorationDate = Math.floor(now.getTime() / 1000);
  const invoice = await stripe.invoices.createPreview({
    customer: idOf(sub.customer),
    subscription: sub.id,
    subscription_details: {
      items: [{ id: item.id, price: priceId }],
      proration_behavior: "always_invoice",
      proration_date: prorationDate,
    },
  });
  return { ...base, amountDueCents: invoice.amount_due, effectiveAt: null, prorationDate };
}

const releaseSchedule = async (stripe, sub) => {
  const scheduleId = idOf(sub.schedule);
  if (scheduleId) await stripe.subscriptionSchedules.release(scheduleId);
  return Boolean(scheduleId);
};

async function scheduleAtPeriodEnd({ stripe, sub, item, priceId }) {
  await releaseSchedule(stripe, sub);
  // reducerea ofertei rămâne pe abonament, cu termenul ei inițial
  const discounts = (sub.discounts || []).map((d) => ({ discount: idOf(d) }));
  const keep = discounts.length ? { discounts } : {};
  const schedule = await stripe.subscriptionSchedules.create({ from_subscription: sub.id });
  try {
    const { start_date, end_date } = schedule.current_phase;
    await stripe.subscriptionSchedules.update(schedule.id, {
      end_behavior: "release",
      proration_behavior: "none",
      phases: [
        { items: [{ price: item.price.id, quantity: 1 }], start_date, end_date, proration_behavior: "none", ...keep },
        { items: [{ price: priceId, quantity: 1 }], iterations: 1, proration_behavior: "none", ...keep },
      ],
    });
  } catch (error) {
    await stripe.subscriptionSchedules.release(schedule.id);
    throw error;
  }
}

/** @returns {{ result: "changed" | "scheduled" | "requires_payment", payUrl?: string }} */
export async function changeSubscription({
  vendorId,
  planCode,
  period,
  prorationDate,
  db = prisma,
  stripe = defaultStripe,
  now = new Date(),
}) {
  const { priceId, sub, item, mode } = await prepareChange({ vendorId, planCode, period, db, stripe, now });

  if (mode === "period_end") {
    await scheduleAtPeriodEnd({ stripe, sub, item, priceId });
    await syncStripeSubscription(sub.id, { db, stripe, now });
    return { result: "scheduled" };
  }

  const age = now.getTime() / 1000 - Number(prorationDate);
  if (!(age >= -5 && age <= PREVIEW_VALID_SECONDS)) throw new SubscriptionError("preview_expired");

  await releaseSchedule(stripe, sub);
  // pending_if_incomplete: Stripe schimbă planul doar după ce diferența e plătită
  await stripe.subscriptions.update(
    sub.id,
    {
      items: [{ id: item.id, price: priceId }],
      proration_behavior: "always_invoice",
      proration_date: prorationDate,
      payment_behavior: "pending_if_incomplete",
    },
    { idempotencyKey: `subscription-change-${sub.id}-${priceId}-${prorationDate}` }
  );

  const row = await syncStripeSubscription(sub.id, { db, stripe, now });
  return row.meta?.pendingChange
    ? { result: "requires_payment", payUrl: row.meta.openInvoice?.url || null }
    : { result: "changed" };
}

export async function cancelScheduledChange({ vendorId, db = prisma, stripe = defaultStripe, now = new Date() }) {
  const { sub } = await loadLive({ db, stripe, vendorId, now });
  if (!(await releaseSchedule(stripe, sub))) throw new SubscriptionError("no_scheduled_change");
  await syncStripeSubscription(sub.id, { db, stripe, now });
}

/* ===================== Anulare / reactivare ===================== */

/** Oprește definitiv abonamentul în Stripe: fără încasări și fără facturi deschise. */
export async function endStripeSubscription({ subscriptionId, comment, db = prisma, stripe = defaultStripe, now }) {
  const sub = await stripe.subscriptions.retrieve(subscriptionId);
  if (!["canceled", "incomplete_expired"].includes(sub.status)) {
    await stripe.subscriptions.cancel(subscriptionId, {
      invoice_now: false,
      prorate: false,
      ...(comment ? { cancellation_details: { comment } } : {}),
    });
  }
  // sincronizarea anulează și facturile rămase deschise
  return syncStripeSubscription(subscriptionId, { db, stripe, now });
}

export async function cancelSubscription({ vendorId, db = prisma, stripe = defaultStripe, now = new Date() }) {
  const { row, sub } = await loadLive({ db, stripe, vendorId, now });
  if (row.status === "canceled_at_period_end") return row;

  // perioada plătită a trecut: nu mai există „final de perioadă”, se oprește încasarea reînnoirii
  if (new Date(row.endAt) <= now) return endStripeSubscription({ subscriptionId: sub.id, db, stripe, now });

  if (sub.pending_update) await voidOpenInvoices(stripe, sub.id); // upgrade neplătit
  await releaseSchedule(stripe, sub);
  await stripe.subscriptions.update(sub.id, { cancel_at_period_end: true });
  return syncStripeSubscription(sub.id, { db, stripe, now });
}

export async function reactivateSubscription({ vendorId, db = prisma, stripe = defaultStripe, now = new Date() }) {
  const { row, sub } = await loadLive({ db, stripe, vendorId, now });
  if (row.status !== "canceled_at_period_end" || new Date(row.endAt) <= now) throw new SubscriptionError("not_canceled");
  await stripe.subscriptions.update(sub.id, sub.cancel_at_period_end ? { cancel_at_period_end: false } : { cancel_at: "" });
  return syncStripeSubscription(sub.id, { db, stripe, now });
}

/** Cont șters: niciun abonament al vânzătorului nu mai poate fi încasat. */
export async function endAllVendorSubscriptions({ vendorId, db = prisma, stripe = defaultStripe }) {
  const rows = await db.vendorSubscription.findMany({
    where: { vendorId, stripeSubscriptionId: { not: null }, status: { in: ["pending", ...LIVE_STATUSES] } },
  });
  for (const row of rows) await endStripeSubscription({ subscriptionId: row.stripeSubscriptionId, db, stripe });

  const checkouts = await db.vendorSubscription.findMany({ where: { vendorId, status: "pending", stripeSubscriptionId: null } });
  for (const row of checkouts) {
    const synced = await closeCheckout({ db, stripe, row });
    if (synced) await endStripeSubscription({ subscriptionId: synced.stripeSubscriptionId, db, stripe });
  }
}

/* ===================== Job ===================== */

const DELETED_VENDOR = { OR: [{ anonymizedAt: { not: null } }, { user: { status: "DELETED" } }] };

/*
 * Accesul NU depinde de job (planul efectiv se calculează din date). Jobul recuperează webhook-uri
 * pierdute și oprește în Stripe abonamentele neplătite după grație, ca să nu fie încasate mai târziu.
 */
export async function runSubscriptionMaintenance({ db = prisma, stripe = defaultStripe, now = new Date() } = {}) {
  const rows = await db.vendorSubscription.findMany({
    where: {
      OR: [
        { stripeSubscriptionId: { not: null }, status: { in: LIVE_STATUSES }, endAt: { lte: now } },
        { stripeSubscriptionId: { not: null }, status: { in: LIVE_STATUSES }, vendor: DELETED_VENDOR },
        { stripeCheckoutSessionId: { not: null }, status: "pending", endAt: { lte: now } },
      ],
    },
    include: { vendor: { select: { anonymizedAt: true, user: { select: { status: true } } } } },
    orderBy: { endAt: "asc" },
    take: 200,
  });

  const result = { checked: rows.length, ended: 0, failed: 0 };
  for (const row of rows) {
    try {
      const synced = row.stripeSubscriptionId
        ? await syncStripeSubscription(row.stripeSubscriptionId, { db, stripe, now })
        : await syncCheckoutSession(await stripe.checkout.sessions.retrieve(row.stripeCheckoutSessionId), { db, stripe, now });
      if (!synced || !LIVE_STATUSES.includes(synced.status)) continue;

      const graceOver = synced.status !== "canceled_at_period_end" && graceEndsAt(synced) <= now;
      const vendorDeleted = Boolean(row.vendor?.anonymizedAt) || row.vendor?.user?.status === "DELETED";
      if (graceOver || vendorDeleted) {
        await endStripeSubscription({
          subscriptionId: synced.stripeSubscriptionId,
          comment: graceOver ? GRACE_EXPIRED_COMMENT : undefined,
          db,
          stripe,
          now,
        });
        result.ended += 1;
      }
    } catch (error) {
      result.failed += 1;
      console.error("[subscription maintenance]", { id: row.id, message: error?.message });
    }
  }

  // locuri rămase rezervate și plăți fără cerere de factură
  try {
    await settleStaleReservations({ db, stripe, now });
    for (const id of await missingInvoiceRequests(db)) await syncStripeSubscription(id, { db, stripe, now });
  } catch (error) {
    result.failed += 1;
    console.error("[subscription maintenance]", { message: error?.message });
  }
  return result;
}

/* ===================== Card, plăți, stare ===================== */

let portalConfigurationId = null;

export async function createPaymentMethodSession({ vendorId, db = prisma, stripe = defaultStripe }) {
  const customer = await customerIdOf(db, vendorId);
  if (!customer) throw new SubscriptionError("no_customer");

  if (!portalConfigurationId) {
    const { data } = await stripe.billingPortal.configurations.list({ active: true, limit: 100 });
    portalConfigurationId = data.find((c) => c.metadata?.artfest === PORTAL_CONFIG_KEY)?.id || null;
  }
  // configurația implicită a contului ar putea permite schimbări de plan în afara regulilor Artfest
  if (!portalConfigurationId) throw new SubscriptionError("portal_not_configured", 503);

  const session = await stripe.billingPortal.sessions.create({
    customer,
    configuration: portalConfigurationId,
    locale: "ro",
    return_url: SETTINGS_URL,
    flow_data: {
      type: "payment_method_update",
      after_completion: { type: "redirect", redirect: { return_url: `${SETTINGS_URL}&subscription=card` } },
    },
  });
  return { url: session.url };
}

/** Plățile din Stripe + facturile fiscale Artfest (dacă există) pentru abonamente. */
export async function listSubscriptionPayments({ vendorId, db = prisma, stripe = defaultStripe }) {
  const [customer, fiscalInvoices] = await Promise.all([
    customerIdOf(db, vendorId),
    db.invoice.findMany({
      where: { vendorId, type: "SUBSCRIPTION", direction: "PLATFORM_TO_VENDOR", provider: { not: "STRIPE" } },
      orderBy: { issueDate: "desc" },
      take: 50,
      select: { id: true, series: true, number: true, issueDate: true, totalGross: true, currency: true, status: true },
    }),
  ]);
  if (!customer) return { payments: [], card: null, fiscalInvoices };

  const [{ data: invoices }, customerData, fiscal] = await Promise.all([
    stripe.invoices.list({ customer, limit: 50 }),
    stripe.customers.retrieve(customer, { expand: ["invoice_settings.default_payment_method"] }),
    fiscalStatusByPayment({ db, vendorId }),
  ]);
  const card = customerData.invoice_settings?.default_payment_method?.card;

  return {
    payments: invoices
      .filter((i) => ["paid", "open", "uncollectible"].includes(i.status))
      .map((i) => ({
        id: i.id,
        number: i.number,
        date: new Date((i.status_transitions?.paid_at || i.created) * 1000),
        amountCents: i.status === "paid" ? i.amount_paid : i.amount_due,
        currency: i.currency.toUpperCase(),
        status: i.status,
        url: i.hosted_invoice_url || null,
        fiscalInvoice: fiscal.get(i.id) || null,
      })),
    card: card ? { brand: card.brand, last4: card.last4, expMonth: card.exp_month, expYear: card.exp_year } : null,
    fiscalInvoices: fiscalInvoices.map((i) => ({ ...i, totalGross: Number(i.totalGross || 0) })),
  };
}

/** Starea afișată vânzătorului. Doar DB, fără apeluri Stripe și fără scrieri. */
export async function getSubscriptionOverview({ vendorId, db = prisma, now = new Date() }) {
  const [effective, pending, customerId] = await Promise.all([
    getEffectivePlan(vendorId, { db, now }),
    db.vendorSubscription.findFirst({ where: { vendorId, status: "pending", endAt: { gt: now } }, orderBy: { createdAt: "desc" } }),
    customerIdOf(db, vendorId),
  ]);

  const sub = effective.planCode === "basic" ? null : effective.subscription;
  const meta = sub?.meta || {};
  const viaStripe = Boolean(sub?.stripeSubscriptionId);
  const grace = isInGrace(sub, now);
  const canceling = sub?.status === "canceled_at_period_end";
  const renews = viaStripe && !canceling && !grace;

  let state = "free";
  if (sub) {
    state = "active";
    if (canceling) state = "canceling";
    // active + perioadă trecută = reînnoirea e în curs de încasare, nu eșuată
    else if (grace) state = sub.status === "past_due" ? "grace" : "renewing";
  }

  const period = sub ? meta.period || effective.plan.interval || null : null;
  const priceCents = sub ? meta.priceCents ?? effective.plan.priceCents : 0;
  const offerPrice = offerPriceAt(meta.offer, effective.planCode, period, now);
  const next = meta.scheduledChange || { planCode: effective.planCode, period, priceCents: meta.priceCents ?? null };
  const nextPriceCents = (sub && offerPriceAt(meta.offer, next.planCode, next.period, sub.endAt)) ?? next.priceCents;
  const canCheckout = !viaStripe || stripeEnded(sub);

  return {
    plan: { code: effective.planCode, name: effective.planName },
    state,
    hasSubscription: Boolean(effective.subscription), // fals = nici măcar Basic activat
    period,
    priceCents: offerPrice ?? priceCents,
    activeOffer: offerPrice === null ? null : { endsAt: meta.offer.endsAt, regularPriceCents: priceCents },
    availableOffer: canCheckout ? await getOfferForVendor({ db, vendorId, now }) : null,
    // câmpurile din Setări -> Date facturare care lipsesc pentru o achiziție nouă ([] = complete)
    billingDetailsMissing: canCheckout ? (await getBillingDetails({ db, vendorId })).missing : [],
    currency: effective.plan.currency || "RON",
    // flat = politica de comision unică (același procent indiferent de proveniența comenzii)
    commissions: {
      artfestOrdersBps: effective.artfestOrdersBps,
      ownOrdersBps: effective.ownOrdersBps,
      flat: Boolean(effective.commissionFlat),
      // politica pe canal: procentul pe fiecare canal de vânzare (null sub celelalte politici)
      byChannel: effective.commissionByChannel || null,
      policyVersion: effective.commissionPolicyVersion || null,
    },
    nextPaymentAt: renews ? sub.endAt : null,
    nextPaymentCents: renews ? nextPriceCents : null,
    paidThrough: sub?.endAt || null,
    graceEndsAt: grace ? graceEndsAt(sub) : null,
    payUrl: grace || meta.pendingChange ? meta.openInvoice?.url || null : null,
    scheduledChange: meta.scheduledChange ? { ...meta.scheduledChange, priceCents: nextPriceCents } : null,
    pendingChange: meta.pendingChange || null,
    paymentPending: Boolean(pending?.stripeCheckoutSessionId),
    hasStripeCustomer: Boolean(customerId),
    actions: {
      checkout: canCheckout,
      change: viaStripe && !canceling && !grace && !meta.pendingChange,
      cancel: viaStripe && !canceling && !stripeEnded(sub),
      reactivate: viaStripe && canceling,
    },
    rights: planRights(effective),
  };
}
