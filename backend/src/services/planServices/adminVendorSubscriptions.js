// backend/src/services/planServices/adminVendorSubscriptions.js
//
// Admin „Abonamente furnizori”: abonamentele EFECTIVE (din VendorSubscription, sincronizate din
// Stripe), nu interesul exprimat la înregistrare (acela rămâne în /admin/vendor-plans).
// Doar CITIRE pentru starea plăților: nimic de aici nu schimbă statusul unui abonament și nu
// marchează o plată ca achitată. Stripe + sincronizarea existentă rămân sursa.

import { prisma as defaultPrisma } from "../../db.js";
import { stripe as defaultStripe } from "../../lib/stripe.js";
import { loadEffectivePlanResolver, isInGrace } from "../effectivePlan.js";
import { offerPriceAt } from "../launchOffer.js";
import { subscriptionIdOfInvoice } from "../../payments/stripeSubscriptionSync.js";
import { PAID_PLAN_CODES, PlanServiceError, planServiceTablesReady } from "./common.js";
import { DOMAIN_STATUS_LABELS } from "./vendorPlanServices.js";

const STATUS_LABELS = {
  active: "Activ",
  grace: "Plată eșuată (în perioada de grație)",
  past_due: "Plată eșuată",
  unpaid: "Plată eșuată",
  canceling: "Anulare programată",
  canceled: "Anulat",
  expired: "Expirat",
};

const MEETING_LABELS = { SCHEDULED: "Programată", COMPLETED: "Finalizată", CANCELLED: "Anulată", NO_ANSWER: "Furnizorul nu a răspuns" };

const ms = (v) => (v ? new Date(v).getTime() : 0);

/** Starea reală a unui rând plătit, la momentul `now`. */
export function realStatus(sub, now) {
  if (!sub) return "expired";
  const live = ms(sub.endAt) > now.getTime();
  if (sub.status === "canceled_at_period_end") return live ? "canceling" : "canceled";
  if (sub.status === "active" && live) return "active";
  if (["active", "past_due"].includes(sub.status) && isInGrace(sub, now)) return "grace";
  if (sub.status === "past_due" || sub.status === "unpaid") return "past_due";
  if (sub.status === "canceled") return "canceled";
  return "expired";
}

const periodOf = (sub) => sub?.meta?.period || sub?.plan?.interval || "month";

/** Tariful plătit acum (oferta de lansare, dacă e în vigoare), în bani. */
export function effectivePriceCents(sub, now) {
  if (!sub) return 0;
  const period = periodOf(sub);
  const regular = sub.meta?.priceCents ?? (period === "year" ? sub.plan?.meta?.pricing?.yearPriceCents : sub.plan?.priceCents) ?? 0;
  return offerPriceAt(sub.meta?.offer, sub.plan?.code, period, now) ?? regular;
}

/** Echivalentul lunar: anual / 12, rotunjit la ban. */
export const monthlyEquivalentCents = (sub, now) => {
  const price = effectivePriceCents(sub, now);
  return periodOf(sub) === "year" ? Math.round(price / 12) : price;
};

// abonamente plătite cu cel puțin o plată confirmată (fără Checkout-uri abandonate)
const wasPaid = (s) => PAID_PLAN_CODES.includes(s.plan?.code) && Boolean(s.stripeSubscriptionId) && Boolean(s.meta?.lastPaidInvoiceId);

async function loadAll(db, now) {
  const vendors = await db.vendor.findMany({
    select: {
      id: true,
      displayName: true,
      phone: true,
      createdAt: true,
      user: { select: { email: true, status: true } },
      services: {
        where: { type: { is: { code: "products" } } },
        select: { id: true, profile: { select: { displayName: true, slug: true } } },
      },
    },
  });
  const live = vendors.filter((v) => v.user?.status !== "DELETED");
  const subs = await db.vendorSubscription.findMany({ where: { vendorId: { in: live.map((v) => v.id) } }, include: { plan: true } });
  // un singur resolver pentru toți (încarcă o dată abonamentele)
  const resolver = await loadEffectivePlanResolver(live.map((v) => v.id), { db, now });
  return { vendors: live, subs, resolver };
}

async function domainAndMeetingState(db, vendorIds, now) {
  if (!(await planServiceTablesReady(db))) return { ready: false, domains: new Map(), meetings: new Map() };
  const [requests, meetings] = await Promise.all([
    db.vendorDomainRequest.findMany({ where: { vendorId: { in: vendorIds } }, orderBy: { slot: "asc" } }),
    db.vendorMeeting.findMany({ where: { vendorId: { in: vendorIds } }, orderBy: { startsAt: "desc" }, select: { vendorId: true, status: true, startsAt: true } }),
  ]);
  const domains = new Map();
  for (const r of requests) if (!domains.has(r.vendorId)) domains.set(r.vendorId, r);
  const meetingByVendor = new Map();
  for (const m of meetings) {
    const current = meetingByVendor.get(m.vendorId);
    const upcoming = m.status === "SCHEDULED" && m.startsAt > now;
    if (!current || (upcoming && !(current.status === "SCHEDULED" && current.startsAt > now))) meetingByVendor.set(m.vendorId, m);
  }
  return { ready: true, domains, meetings: meetingByVendor };
}

/* ---------- sumar ---------- */

export async function getSubscriptionsSummary({ db = defaultPrisma, now = new Date() } = {}) {
  const { vendors, subs, resolver } = await loadAll(db, now);
  const counts = {
    basic: 0,
    pro: 0,
    business: 0,
    monthly: 0,
    yearly: 0,
    promotional: 0,
    failedPayments: 0,
    cancelScheduled: 0,
    expired: 0,
  };
  let mrrCents = 0;
  let mrrWithCancelingCents = 0;

  for (const vendor of vendors) {
    const effective = resolver(vendor.id);
    const sub = effective.planCode !== "basic" ? effective.subscription : null;
    if (!sub) {
      counts.basic += 1;
      if (subs.some((s) => s.vendorId === vendor.id && wasPaid(s))) counts.expired += 1;
      continue;
    }
    counts[effective.planCode] = (counts[effective.planCode] || 0) + 1;
    if (periodOf(sub) === "year") counts.yearly += 1;
    else counts.monthly += 1;
    if (offerPriceAt(sub.meta?.offer, sub.plan?.code, periodOf(sub), now) !== null) counts.promotional += 1;
    const status = realStatus(sub, now);
    if (status === "grace" || status === "past_due") counts.failedPayments += 1;
    const monthly = monthlyEquivalentCents(sub, now);
    mrrWithCancelingCents += monthly;
    if (status === "canceling") counts.cancelScheduled += 1;
    else mrrCents += monthly;
  }

  return {
    counts,
    recurring: {
      currency: "RON",
      mrrCents,
      mrrWithCancelingCents,
      note: "Venit lunar echivalent: abonamentele lunare la tariful actual (inclusiv oferta de lansare), cele anuale împărțite la 12. Fără TVA și fără comisioanele Stripe. Abonamentele cu anulare programată sunt excluse din prima valoare.",
    },
    generatedAt: now.toISOString(),
  };
}

/* ---------- tabel ---------- */

const SORTS = {
  vendor: (r) => r.vendorName.toLowerCase(),
  plan: (r) => r.planCode,
  status: (r) => r.status,
  price: (r) => r.monthlyCents,
  lastPayment: (r) => ms(r.lastPaidAt),
  next: (r) => ms(r.nextDate),
  created: (r) => ms(r.startAt),
};

export async function listSubscriptions({ db = defaultPrisma, now = new Date(), query = {} } = {}) {
  const { vendors, subs, resolver } = await loadAll(db, now);
  const byVendor = new Map(vendors.map((v) => [v.id, v]));
  const paidVendors = [...new Set(subs.filter(wasPaid).map((s) => s.vendorId))];
  const states = await domainAndMeetingState(db, paidVendors, now);

  let rows = paidVendors.map((vendorId) => {
    const vendor = byVendor.get(vendorId);
    const effective = resolver(vendorId);
    const current =
      (effective.planCode !== "basic" && effective.subscription) ||
      subs.filter((s) => s.vendorId === vendorId && wasPaid(s)).sort((a, b) => ms(b.startAt) - ms(a.startAt))[0];
    const status = realStatus(current, now);
    const renews = status === "active" || status === "grace";
    const domain = states.domains.get(vendorId);
    const meeting = states.meetings.get(vendorId);
    return {
      vendorId,
      subscriptionId: current.id,
      vendorName: vendor?.displayName || "—",
      email: vendor?.user?.email || null,
      stores: (vendor?.services || []).map((s) => s.profile?.displayName).filter(Boolean),
      planCode: current.plan?.code,
      planName: current.plan?.name,
      status,
      statusLabel: STATUS_LABELS[status],
      period: periodOf(current),
      priceCents: effectivePriceCents(current, now),
      monthlyCents: monthlyEquivalentCents(current, now),
      promotional: offerPriceAt(current.meta?.offer, current.plan?.code, periodOf(current), now) !== null,
      currency: current.plan?.currency || "RON",
      lastPaidAt: current.meta?.lastPaidAt || null,
      nextDate: current.endAt,
      nextKind: renews ? "payment" : "expiry",
      startAt: current.startAt,
      domainStatus: domain?.status || null,
      domainStatusLabel: domain ? DOMAIN_STATUS_LABELS[domain.status] : states.ready ? "Fără solicitare" : "Migrație neaplicată",
      meetingStatus: meeting?.status || null,
      meetingLabel: meeting ? MEETING_LABELS[meeting.status] : "Fără programare",
      meetingAt: meeting?.startsAt || null,
    };
  });

  const q = String(query.q || "").trim().toLowerCase();
  if (q) rows = rows.filter((r) => [r.vendorName, r.email, ...r.stores].some((v) => String(v || "").toLowerCase().includes(q)));
  if (query.plan) rows = rows.filter((r) => r.planCode === query.plan);
  if (query.status) rows = rows.filter((r) => (query.status === "failed" ? ["grace", "past_due"].includes(r.status) : r.status === query.status));
  if (query.period) rows = rows.filter((r) => r.period === query.period);
  if (query.promo === "1") rows = rows.filter((r) => r.promotional);
  if (query.domain) rows = rows.filter((r) => (query.domain === "none" ? !r.domainStatus : r.domainStatus === query.domain));

  const sortKey = SORTS[query.sort] ? query.sort : "created";
  const dir = query.dir === "asc" ? 1 : -1;
  rows.sort((a, b) => {
    const x = SORTS[sortKey](a);
    const y = SORTS[sortKey](b);
    return (x > y ? 1 : x < y ? -1 : 0) * dir;
  });

  const pageSize = Math.min(Math.max(Number(query.pageSize) || 25, 5), 100);
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(Number(query.page) || 1, 1), pages);
  return { items: rows.slice((page - 1) * pageSize, page * pageSize), total, page, pages, pageSize, planServicesReady: states.ready };
}

/* ---------- fișa individuală ---------- */

export async function getSubscriptionDetail({ db = defaultPrisma, vendorId, now = new Date() }) {
  const vendor = await db.vendor.findUnique({
    where: { id: vendorId },
    select: {
      id: true,
      displayName: true,
      phone: true,
      email: true,
      city: true,
      createdAt: true,
      isActive: true,
      user: { select: { email: true, phone: true, firstName: true, lastName: true, status: true, createdAt: true } },
      billing: {
        select: {
          legalType: true,
          vendorName: true,
          companyName: true,
          cui: true,
          regCom: true,
          address: true,
          email: true,
          contactPerson: true,
          phone: true,
          vatStatus: true,
          traderStatus: true,
        },
      },
      services: {
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          isActive: true,
          status: true,
          createdAt: true,
          type: { select: { code: true, name: true } },
          profile: { select: { displayName: true, slug: true } },
          _count: { select: { products: true } },
        },
      },
    },
  });
  if (!vendor) throw new PlanServiceError(404, "vendor_not_found", "Furnizorul nu există.");

  const resolver = await loadEffectivePlanResolver([vendorId], { db, now });
  const effective = resolver(vendorId);
  const subs = await db.vendorSubscription.findMany({ where: { vendorId }, include: { plan: true }, orderBy: { createdAt: "asc" } });
  const current = effective.planCode !== "basic" ? effective.subscription : null;

  // istoricul: fiecare abonament + schimbările de plan din meta.planHistory + anulările
  const history = [];
  for (const s of subs) {
    if (s.plan?.code === "basic" && !s.stripeSubscriptionId) {
      history.push({ at: s.startAt, kind: "basic", label: "Basic (gratuit)" });
      continue;
    }
    if (!wasPaid(s)) {
      history.push({ at: s.createdAt, kind: "checkout_unpaid", label: `Checkout ${s.plan?.name} fără plată confirmată` });
      continue;
    }
    history.push({ at: s.startAt, kind: "start", label: `Abonament ${s.plan?.name} (${periodOf(s) === "year" ? "anual" : "lunar"})` });
    for (const h of s.meta?.planHistory || []) {
      history.push({ at: h.until, kind: "plan_change", label: `Schimbare plan: din ${h.planCode || "?"} în alt plan` });
    }
    if (s.meta?.scheduledChange) {
      history.push({ at: s.meta.scheduledChange.effectiveAt, kind: "scheduled", label: `Programat: ${s.meta.scheduledChange.planName} (${s.meta.scheduledChange.period === "year" ? "anual" : "lunar"})` });
    }
    const status = realStatus(s, now);
    if (status === "canceling") history.push({ at: s.updatedAt, kind: "cancel_scheduled", label: `Anulare programată, activ până la ${new Date(s.endAt).toISOString().slice(0, 10)}` });
    if (status === "canceled" || status === "expired") history.push({ at: s.endAt, kind: status, label: STATUS_LABELS[status] });
  }
  history.sort((a, b) => ms(a.at) - ms(b.at));

  const ready = await planServiceTablesReady(db);
  const [domainRequests, meetings, notes] = ready
    ? await Promise.all([
        db.vendorDomainRequest.findMany({
          where: { vendorId },
          orderBy: { slot: "asc" },
          include: { service: { select: { id: true, profile: { select: { displayName: true } } } } },
        }),
        db.vendorMeeting.findMany({ where: { vendorId }, orderBy: { startsAt: "desc" }, take: 50 }),
        db.vendorAdminNote.findMany({ where: { vendorId }, orderBy: { createdAt: "desc" }, take: 100 }),
      ])
    : [[], [], []];

  const stores = vendor.services.filter((s) => s.type?.code === "products");
  let independentStores = null;
  if (db.independentStore) {
    independentStores = await db.independentStore
      .findMany({ where: { serviceId: { in: stores.map((s) => s.id) } }, select: { serviceId: true, status: true, publishedAt: true, draftUpdatedAt: true } })
      .catch((error) => (error?.code === "P2021" || error?.code === "P2022" ? null : Promise.reject(error)));
  }

  return {
    vendor: {
      id: vendor.id,
      displayName: vendor.displayName,
      isActive: vendor.isActive,
      createdAt: vendor.createdAt,
      contact: {
        email: vendor.user?.email || vendor.email || null,
        phone: vendor.phone || vendor.billing?.phone || vendor.user?.phone || null,
        name: [vendor.user?.firstName, vendor.user?.lastName].filter(Boolean).join(" ") || null,
        accountStatus: vendor.user?.status || null,
      },
      company: vendor.billing || null,
    },
    stores: stores.map((s) => ({
      id: s.id,
      name: s.profile?.displayName || null,
      slug: s.profile?.slug || null,
      isActive: s.isActive,
      status: s.status,
      products: s._count.products,
      independentStore: independentStores?.find((i) => i.serviceId === s.id) || null,
    })),
    counts: { stores: stores.length, products: stores.reduce((n, s) => n + s._count.products, 0) },
    independentStoresAvailable: independentStores !== null,
    subscription: current
      ? {
          id: current.id,
          planCode: current.plan?.code,
          planName: current.plan?.name,
          status: realStatus(current, now),
          statusLabel: STATUS_LABELS[realStatus(current, now)],
          period: periodOf(current),
          priceCents: effectivePriceCents(current, now),
          regularPriceCents: current.meta?.priceCents ?? null,
          currency: current.plan?.currency || "RON",
          offer: current.meta?.offer || null,
          startAt: current.startAt,
          paidThrough: current.endAt,
          lastPaidAt: current.meta?.lastPaidAt || null,
          stripeSubscriptionId: current.stripeSubscriptionId,
          openInvoice: current.meta?.openInvoice || null,
          scheduledChange: current.meta?.scheduledChange || null,
        }
      : { planCode: "basic", planName: "Basic", status: "free" },
    history,
    domainRequests: domainRequests.map((r) => ({ ...r, statusLabel: DOMAIN_STATUS_LABELS[r.status], store: r.service ? { id: r.service.id, name: r.service.profile?.displayName } : null, service: undefined })),
    meetings: meetings.map((m) => ({ ...m, statusLabel: MEETING_LABELS[m.status] })),
    notes,
    planServicesReady: ready,
    aiCredits: await readAiCreditWallet(db, vendorId, current?.plan?.code || "basic"),
  };
}

/**
 * Portofelul de credite AI (services/ai/aiCreditWallet.js), DOAR citire: alocarea o face portofelul
 * la prima utilizare după schimbarea planului (diferența după upgrade), nu fișa Admin.
 */
async function readAiCreditWallet(db, vendorId, planCode) {
  if (!db.aiCreditWallet) return { available: false, note: "Portofelul de credite AI nu este disponibil în această versiune." };
  try {
    const w = await db.aiCreditWallet.findUnique({ where: { vendorId } });
    if (!w) return { available: true, wallet: null, note: "Portofelul se creează la prima utilizare a creditelor de către furnizor." };
    const synced = (w.planCode || "basic") === planCode;
    return {
      available: true,
      wallet: {
        monthly: w.monthlyCredits,
        bonus: w.bonusCredits,
        purchased: w.purchasedCredits,
        deficit: w.deficitCredits,
        monthlyAllowance: w.monthlyAllowance,
        period: w.monthlyPeriod,
        planCode: w.planCode,
        updatedAt: w.updatedAt,
      },
      synced,
      note: synced ? null : "Alocarea pentru planul actual se aplică la următoarea deschidere a creditelor de către furnizor.",
    };
  } catch (error) {
    if (error?.code === "P2021" || error?.code === "P2022") return { available: false, note: "Migrația creditelor AI nu este aplicată." };
    throw error;
  }
}

/* ---------- încasări (Stripe, doar citire) ---------- */

const collectionsCache = new Map();
const CACHE_MS = 5 * 60 * 1000;

/**
 * Sumele încasate efectiv în perioadă (facturi Stripe plătite ale abonamentelor Artfest) și
 * rambursările. Separat de venitul recurent. Citește din Stripe, cu cache 5 minute.
 */
export async function getCollections({ db = defaultPrisma, stripe = defaultStripe, from, to, now = new Date() }) {
  const start = from ? new Date(from) : new Date(now.getFullYear(), now.getMonth(), 1);
  const end = to ? new Date(to) : now;
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
    throw new PlanServiceError(400, "invalid_period", "Perioada nu este validă.");
  }
  const cacheKey = `${start.toISOString()}|${end.toISOString()}`;
  const cached = collectionsCache.get(cacheKey);
  if (cached && now.getTime() - cached.at < CACHE_MS) return cached.value;

  const rows = await db.vendorSubscription.findMany({
    where: { stripeSubscriptionId: { not: null } },
    select: { stripeSubscriptionId: true, stripeCustomerId: true },
  });
  const ours = new Set(rows.map((r) => r.stripeSubscriptionId));
  const customers = new Set(rows.map((r) => r.stripeCustomerId).filter(Boolean));
  const created = { gte: Math.floor(start.getTime() / 1000), lte: Math.floor(end.getTime() / 1000) };

  let collectedCents = 0;
  let invoices = 0;
  const paymentIntents = new Set();
  let startingAfter;
  for (let page = 0; page < 20; page += 1) {
    const { data, has_more: more } = await stripe.invoices.list({ status: "paid", created, limit: 100, ...(startingAfter ? { starting_after: startingAfter } : {}) });
    for (const invoice of data) {
      if (!ours.has(subscriptionIdOfInvoice(invoice)) || !(invoice.amount_paid > 0)) continue;
      collectedCents += invoice.amount_paid;
      invoices += 1;
      const pi = typeof invoice.payment_intent === "string" ? invoice.payment_intent : invoice.payment_intent?.id;
      if (pi) paymentIntents.add(pi);
    }
    if (!more || !data.length) break;
    startingAfter = data.at(-1).id;
  }

  let refundedCents = 0;
  let refunds = 0;
  startingAfter = undefined;
  for (let page = 0; page < 10; page += 1) {
    const { data, has_more: more } = await stripe.refunds.list({ created, limit: 100, expand: ["data.charge"], ...(startingAfter ? { starting_after: startingAfter } : {}) });
    for (const refund of data) {
      const charge = typeof refund.charge === "object" ? refund.charge : null;
      const pi = typeof refund.payment_intent === "string" ? refund.payment_intent : refund.payment_intent?.id;
      const isOurs = (pi && paymentIntents.has(pi)) || (charge?.customer && customers.has(typeof charge.customer === "string" ? charge.customer : charge.customer.id));
      if (!isOurs || refund.status === "failed" || refund.status === "canceled") continue;
      refundedCents += refund.amount;
      refunds += 1;
    }
    if (!more || !data.length) break;
    startingAfter = data.at(-1).id;
  }

  const value = {
    from: start.toISOString(),
    to: end.toISOString(),
    currency: "RON",
    collectedCents,
    invoices,
    refundedCents,
    refunds,
    netCents: collectedCents - refundedCents,
    note: "Sume brute încasate prin Stripe pentru abonamente (cu TVA, dacă se aplică), înainte de comisioanele Stripe.",
  };
  collectionsCache.set(cacheKey, { at: now.getTime(), value });
  return value;
}

/* ---------- notițe interne ---------- */

export async function addAdminNote({ db = defaultPrisma, vendorId, body, authorUserId }) {
  const text = String(body || "").trim();
  if (!text) throw new PlanServiceError(400, "empty_note", "Notița este goală.");
  if (!(await planServiceTablesReady(db))) throw new PlanServiceError(503, "plan_services_unavailable", "Migrația bazei de date nu este aplicată.");
  const vendor = await db.vendor.findUnique({ where: { id: vendorId }, select: { id: true } });
  if (!vendor) throw new PlanServiceError(404, "vendor_not_found", "Furnizorul nu există.");
  return db.vendorAdminNote.create({ data: { vendorId, body: text.slice(0, 5000), authorUserId: authorUserId ?? null } });
}

export { STATUS_LABELS, MEETING_LABELS };
