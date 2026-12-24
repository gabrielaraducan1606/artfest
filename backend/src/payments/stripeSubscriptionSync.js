// src/payments/stripeSubscriptionSync.js
//
// Starea unui abonament plătit se DERIVĂ mereu din Stripe (abonament + facturi plătite),
// nu din conținutul evenimentului primit. De aceea evenimentele duplicate sau sosite în altă
// ordine dau același rezultat. Folosit de webhook, Admin, acțiunile vânzătorului și job.
//
// Reguli:
//  - endAt = finalul ultimei perioade PLĂTITE (Stripe avansează perioada și când plata eșuează);
//  - fără nicio factură plătită -> pending / expired: prima plată eșuată nu dă acces;
//  - past_due = reînnoire neplătită a unui abonament plătit anterior; grația se calculează din
//    endAt (services/effectivePlan.js), deci nu se reia la fiecare încercare de plată;
//  - planul vine din prețul Stripe al abonamentului, nu din metadata sau din browser;
//  - rândul Basic al vânzătorului rămâne neatins: la final, planul efectiv redevine Basic.

import { prisma } from "../db.js";
import { stripe as defaultStripe } from "../lib/stripe.js";
import { LAUNCH_OFFER } from "../config/subscriptionPlans.js";
import { graceEndsAt } from "../services/effectivePlan.js";
import { markOfferUsed, offerOfSubscription, releaseOffer } from "../services/launchOffer.js";
import { recordPaidInvoices } from "../services/subscriptionInvoices.js";
import { onSubscriptionSynced } from "../services/planServices/domainRequests.js";

export const SUBSCRIPTION_METADATA_KIND = "vendor_subscription";
export const GRACE_EXPIRED_COMMENT = "artfest_grace_expired";
const MAX_ATTEMPTS = 6;

const toDate = (seconds) => (seconds ? new Date(seconds * 1000) : null);
const toIso = (seconds) => toDate(seconds)?.toISOString() ?? null;
export const idOf = (value) => (typeof value === "string" ? value : value?.id) || null;

/** Versiunile noi ale API-ului mută abonamentul facturii în `parent`. */
export const subscriptionIdOfInvoice = (invoice) =>
  idOf(invoice?.subscription) || idOf(invoice?.parent?.subscription_details?.subscription);

export const currentItem = (sub) => sub?.items?.data?.[0] || null;

/** Perioada celei mai recente facturi plătite. Liniile negative (credit la upgrade) nu contează. */
export function lastPaidPeriod(invoices) {
  const periods = invoices
    .filter((invoice) => invoice.status === "paid")
    .map((invoice) => {
      const lines = (invoice.lines?.data || []).filter((l) => l.amount >= 0 && l.period?.end > l.period?.start);
      if (!lines.length) return null;
      return {
        invoiceId: invoice.id,
        created: invoice.created,
        paidAt: invoice.status_transitions?.paid_at || invoice.created,
        end: Math.max(...lines.map((l) => l.period.end)),
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.created - a.created || b.end - a.end);
  return periods[0] || null;
}

const hasEnded = (sub) => ["canceled", "incomplete_expired"].includes(sub.status);
export const willCancel = (sub) => Boolean(sub.cancel_at_period_end || sub.cancel_at);

/** @returns {{ status: string, endAt: Date | null }} endAt null = nicio perioadă plătită */
export function deriveSubscriptionState(sub, paid, now) {
  const ended = hasEnded(sub);
  if (!paid) return { status: ended ? "expired" : "pending", endAt: null };

  const paidThrough = toDate(paid.end);

  if (ended) {
    const unpaidRenewal = sub.cancellation_details?.reason === "payment_failed";
    // Stripe poate renunța la încercări înainte de cele 3 zile; grația promisă rămâne
    if (unpaidRenewal && now < graceEndsAt({ endAt: paidThrough })) return { status: "past_due", endAt: paidThrough };
    const endedAt = toDate(sub.ended_at || sub.canceled_at) || paidThrough;
    return {
      status:
        unpaidRenewal || sub.cancellation_details?.comment === GRACE_EXPIRED_COMMENT ? "expired" : "canceled",
      endAt: endedAt < paidThrough ? endedAt : paidThrough,
    };
  }

  if (willCancel(sub)) return { status: "canceled_at_period_end", endAt: paidThrough };
  if (paidThrough > now || sub.status === "active" || sub.status === "trialing") {
    // perioada trecută + active = factura de reînnoire e încă în curs de încasare
    return { status: "active", endAt: paidThrough };
  }
  return { status: "past_due", endAt: paidThrough };
}

/** Schimbarea programată la finalul perioadei (subscription schedule), dacă există. */
function scheduledPrice(sub) {
  const schedule = typeof sub.schedule === "object" ? sub.schedule : null;
  if (!schedule || !["active", "not_started"].includes(schedule.status)) return null;
  const currentEnd = schedule.current_phase?.end_date;
  const next = (schedule.phases || []).find((phase) => currentEnd && phase.start_date >= currentEnd);
  const priceId = idOf(next?.items?.[0]?.price);
  return priceId ? { priceId, effectiveAt: toIso(next.start_date) } : null;
}

export async function findPlanByPrice(db, priceId) {
  if (!priceId) return null;
  const plan = await db.subscriptionPlan.findFirst({
    where: { OR: [{ stripePriceMonthId: priceId }, { stripePriceYearId: priceId }] },
  });
  return plan ? { plan, period: plan.stripePriceYearId === priceId ? "year" : "month" } : null;
}

async function describeTarget(db, priceId) {
  const found = await findPlanByPrice(db, priceId);
  if (!found) return null;
  const { plan, period } = found;
  return {
    planCode: plan.code,
    planName: plan.name,
    period,
    priceCents: period === "year" ? plan.meta?.pricing?.yearPriceCents ?? null : plan.priceCents,
  };
}

// rândul creat la pornirea Checkout-ului; metadata e scrisă doar de serverul Artfest
async function findCheckoutRow(db, sub) {
  const { pendingVendorSubscriptionId: id, vendorId } = sub.metadata || {};
  if (!id) return null;
  const row = await db.vendorSubscription.findUnique({ where: { id }, include: { plan: true } });
  return row && row.vendorId === vendorId && row.stripeCustomerId === idOf(sub.customer) ? row : null;
}

const openInvoiceOf = (sub) => {
  const invoice = typeof sub.latest_invoice === "object" ? sub.latest_invoice : null;
  return invoice?.status === "open" && !hasEnded(sub)
    ? {
        id: invoice.id,
        url: invoice.hosted_invoice_url || null,
        amountCents: invoice.amount_remaining ?? invoice.amount_due ?? null,
        attempted: Boolean(invoice.attempted),
        nextAttemptAt: toIso(invoice.next_payment_attempt),
      }
    : null;
};

async function buildData({ db, sub, row, invoices, now }) {
  const paid = lastPaidPeriod(invoices);
  const state = deriveSubscriptionState(sub, paid, now);
  const price = currentItem(sub)?.price;
  const found = await findPlanByPrice(db, price?.id);
  const meta = row?.meta && typeof row.meta === "object" ? row.meta : {};

  if (!found && !row?.stripeSubscriptionId) {
    // plată reală pentru un preț necunoscut: eroare -> Stripe reîncearcă până e corectată configurația
    throw new Error(`subscription_price_unknown:${price?.id}`);
  }
  if (!found) console.error("[subscription sync] preț Stripe necunoscut, planul rămâne neschimbat", { subscriptionId: sub.id });

  const planId = found?.plan.id ?? row.planId;
  const changedPlan = Boolean(row?.stripeSubscriptionId && row.planId !== planId);
  const target = scheduledPrice(sub);
  const scheduled = target && (await describeTarget(db, target.priceId));
  const pendingPriceId = idOf(sub.pending_update?.subscription_items?.[0]?.price);
  const pending = pendingPriceId && (await describeTarget(db, pendingPriceId));

  return {
    planId,
    status: state.status,
    ...(state.endAt ? { endAt: state.endAt } : {}),
    ...(row?.stripeSubscriptionId && row.status !== "pending" ? {} : { startAt: toDate(sub.start_date) || now }),
    trialDays: null,
    trialStartsAt: null,
    trialEndsAt: null,
    stripeCustomerId: idOf(sub.customer),
    stripeSubscriptionId: sub.id,
    meta: {
      ...meta,
      planCode: found?.plan.code ?? row.plan?.code ?? null,
      period: price?.recurring?.interval ?? found?.period ?? null,
      priceCents: price?.unit_amount ?? null,
      offer: offerOfSubscription(sub, idOf),
      stripeStatus: sub.status,
      cancelAtPeriodEnd: willCancel(sub),
      lastPaidInvoiceId: paid?.invoiceId ?? null,
      lastPaidAt: toIso(paid?.paidAt) ?? meta.lastPaidAt ?? null, // afișat în Admin; nu decide nimic
      openInvoice: openInvoiceOf(sub),
      scheduledChange: scheduled ? { ...scheduled, effectiveAt: target.effectiveAt } : null,
      pendingChange: pending ? { ...pending, expiresAt: toIso(sub.pending_update.expires_at) } : null,
      ...(changedPlan
        ? { planHistory: [...(meta.planHistory || []), { planId: row.planId, planCode: row.plan?.code ?? null, until: now.toISOString() }] }
        : {}),
    },
  };
}

/*
 * Cardul salvat de Checkout pe abonament are prioritate față de cardul implicit al clientului,
 * deci schimbarea cardului în portal nu ar avea efect. Îl mutăm pe client. Nu e critic.
 */
async function moveCardToCustomer(stripe, sub) {
  const paymentMethod = idOf(sub.default_payment_method);
  if (!paymentMethod || !["active", "past_due"].includes(sub.status)) return;
  try {
    await stripe.customers.update(idOf(sub.customer), { invoice_settings: { default_payment_method: paymentMethod } });
    await stripe.subscriptions.update(sub.id, { default_payment_method: "" });
  } catch (error) {
    console.error("[subscription sync] cardul implicit nu a fost mutat pe client", { subscriptionId: sub.id, message: error?.message });
  }
}

// o factură rămasă deschisă după închidere ar putea fi plătită fără ca abonamentul să revină
export async function voidOpenInvoices(stripe, subscriptionId) {
  const { data } = await stripe.invoices.list({ subscription: subscriptionId, status: "open", limit: 20 });
  for (const invoice of data) await stripe.invoices.voidInvoice(invoice.id);
}

// locul din oferta de lansare: ocupat definitiv la prima plată, eliberat dacă abonamentul moare neplătit
async function settleOffer(db, sub, row, now) {
  if (sub.metadata?.offerCode !== LAUNCH_OFFER.code) return;
  if (row.meta?.lastPaidInvoiceId) {
    await markOfferUsed(db, { vendorId: row.vendorId, vendorSubscriptionId: row.id, stripeSubscriptionId: sub.id, now });
  } else if (hasEnded(sub)) {
    await releaseOffer(db, row.id, now);
  }
}

/**
 * @returns {Promise<object | null>} rândul VendorSubscription actualizat; null = abonament care nu e al unui vânzător Artfest
 */
export async function syncStripeSubscription(subscriptionId, { db = prisma, stripe = defaultStripe, now } = {}) {
  if (!subscriptionId) return null;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    // rândul se citește ÎNAINTEA Stripe: dacă altă sincronizare scrie între timp, updatedAt diferă și reluăm
    let row = await db.vendorSubscription.findUnique({ where: { stripeSubscriptionId: subscriptionId }, include: { plan: true } });
    const sub = await stripe.subscriptions.retrieve(subscriptionId, { expand: ["latest_invoice", "schedule", "discounts"] });

    if (!row) {
      if (sub.metadata?.kind !== SUBSCRIPTION_METADATA_KIND) return null;
      row = await findCheckoutRow(db, sub);
      if (row?.stripeSubscriptionId === sub.id) continue;
      if (row?.stripeSubscriptionId) row = null;
    }

    const { data: invoices } = await stripe.invoices.list({ subscription: sub.id, status: "paid", limit: 20 });
    const at = now || new Date();
    const data = await buildData({ db, sub, row, invoices, now: at });

    try {
      if (row) {
        const { count } = await db.vendorSubscription.updateMany({ where: { id: row.id, updatedAt: row.updatedAt }, data });
        if (count !== 1) continue;
      } else {
        await db.vendorSubscription.create({ data: { endAt: at, ...data, vendorId: sub.metadata.vendorId } });
      }
    } catch (error) {
      if (error?.code === "P2002") continue; // altă procesare a legat același abonament
      throw error;
    }

    const saved = await db.vendorSubscription.findUnique({ where: { stripeSubscriptionId: subscriptionId }, include: { plan: true } });
    await settleOffer(db, sub, saved, at);
    await recordPaidInvoices({ db, row: saved, invoices, findPlanByPrice });
    // după prima plată confirmată: solicitarea de domeniu + bun venit, idempotent; nu aruncă
    await onSubscriptionSynced({ db, row: saved, now: at });

    if (hasEnded(sub)) await voidOpenInvoices(stripe, sub.id);
    else await moveCardToCustomer(stripe, sub);
    return saved;
  }

  throw new Error("subscription_sync_conflict");
}

/** Checkout expirat sau terminat: rândul pending se închide, respectiv abonamentul se sincronizează. */
export async function syncCheckoutSession(session, { db = prisma, stripe = defaultStripe, now } = {}) {
  const subscriptionId = idOf(session?.subscription);
  if (subscriptionId) return syncStripeSubscription(subscriptionId, { db, stripe, now });

  const id = session?.metadata?.pendingVendorSubscriptionId;
  if (session?.status === "expired" && id) {
    await db.vendorSubscription.updateMany({
      where: { id, status: "pending", stripeSubscriptionId: null },
      data: { status: "expired" },
    });
    await releaseOffer(db, id, now);
  }
  return null;
}
