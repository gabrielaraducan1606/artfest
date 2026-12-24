// backend/src/services/launchOffer.js
//
// Locurile ofertei de lansare (LAUNCH_OFFER din config/subscriptionPlans.js). Prețul redus îl aplică
// Stripe, prin cupon: 12 luni, apoi prețul întreg, fără vreun job Artfest.
//
// Un loc:
//  - se REZERVĂ la deschiderea Checkout-ului, sub un lock unic pe ofertă: cererile simultane se
//    numără pe rând, deci nu se poate depăși limita;
//  - devine FOLOSIT la prima plată confirmată de Stripe. Definitiv: anularea nu îl eliberează și nu
//    redă oferta vânzătorului;
//  - se ELIBEREAZĂ doar când Stripe confirmă că sesiunea s-a închis fără plată, niciodată doar pentru
//    că a trecut timpul: o plată făcută în ultimul minut nu-și poate pierde locul.
//
// Fără tabelele ofertei (migrația neaplicată), oferta nu există și se cumpără la prețul întreg.

import { prisma as defaultPrisma } from "../db.js";
import { LAUNCH_OFFER } from "../config/subscriptionPlans.js";

const { code } = LAUNCH_OFFER;
const TAKEN = ["RESERVED", "USED"];

export const normalizeTaxId = (value) => String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^RO/, "") || null;

export async function loadOffer(db = defaultPrisma) {
  if (!db.subscriptionOffer) return null; // client Prisma negenerat
  try {
    return await db.subscriptionOffer.findUnique({ where: { code } });
  } catch (error) {
    if (error?.code === "P2021") return null; // tabel inexistent
    throw error;
  }
}

export const isOfferOpen = (offer, now = new Date()) =>
  Boolean(offer?.enabled && (!offer.endsAt || new Date(offer.endsAt) > now));

export const isOfferChoice = (planCode, period) => planCode === LAUNCH_OFFER.planCode && period === LAUNCH_OFFER.period;

const othersTaken = (db, vendorId) =>
  db.subscriptionOfferClaim.count({ where: { offerCode: code, status: { in: TAKEN }, vendorId: { not: vendorId } } });

export const isOfferFull = async (db, offer, vendorId) => (await othersTaken(db, vendorId)) >= offer.maxClaims;

async function vendorTaxId(db, vendorId) {
  const billing = await db.vendorBilling.findUnique({ where: { vendorId }, select: { cui: true } });
  return normalizeTaxId(billing?.cui);
}

/** Un singur beneficiu per vânzător, inclusiv pentru aceeași firmă cu alt cont. */
async function alreadyBenefited(db, vendorId, taxId) {
  const own = await db.subscriptionOfferClaim.findUnique({ where: { offerCode_vendorId: { offerCode: code, vendorId } } });
  if (own?.status === "USED") return true;
  if (!taxId) return false;
  return Boolean(
    await db.subscriptionOfferClaim.findFirst({
      where: { offerCode: code, taxId, status: { in: TAKEN }, vendorId: { not: vendorId } },
    })
  );
}

/** Oferta pe care ar primi-o acum vânzătorul; null = preț întreg. Doar informativ, decide rezervarea. */
export async function getOfferForVendor({ db = defaultPrisma, vendorId, now = new Date() }) {
  const offer = await loadOffer(db);
  if (!isOfferOpen(offer, now)) return null;
  if (await isOfferFull(db, offer, vendorId)) return null;
  if (await alreadyBenefited(db, vendorId, await vendorTaxId(db, vendorId))) return null;
  const { planCode, period, priceCents, months } = LAUNCH_OFFER;
  return { planCode, period, priceCents, months, maxClaims: offer.maxClaims };
}

/**
 * Starea publică a ofertei (paginile de abonamente, fără cont): pornită, în termen și cu locuri libere.
 * Nu spune nimic despre un vânzător anume: eligibilitatea lui vine din getOfferForVendor.
 * Locurile rezervate (plată în curs) se numără ca ocupate, ca la rezervare.
 */
export async function getPublicOfferState({ db = defaultPrisma, now = new Date() } = {}) {
  const offer = await loadOffer(db);
  if (!isOfferOpen(offer, now)) return null;
  const taken = await db.subscriptionOfferClaim.count({ where: { offerCode: code, status: { in: TAKEN } } });
  if (taken >= offer.maxClaims) return null;
  const { planCode, period, priceCents, months } = LAUNCH_OFFER;
  return { planCode, period, priceCents, months, maxClaims: offer.maxClaims };
}

/**
 * Rezervă locul pentru rândul de abonament tocmai creat, în ACEEAȘI tranzacție cu el.
 * Un vânzător care redeschide plata își mută rezervarea, nu ocupă un loc nou.
 * @returns {Promise<boolean>} false = fără ofertă
 */
export async function reserveOffer(tx, { vendorId, vendorSubscriptionId, now }) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`subscription-offer:${code}`}))`;
  const offer = await tx.subscriptionOffer.findUnique({ where: { code } });
  if (!isOfferOpen(offer, now) || (await isOfferFull(tx, offer, vendorId))) return false;

  const taxId = await vendorTaxId(tx, vendorId);
  if (await alreadyBenefited(tx, vendorId, taxId)) return false;

  const data = { status: "RESERVED", taxId, vendorSubscriptionId, reservedAt: now, releasedAt: null };
  await tx.subscriptionOfferClaim.upsert({
    where: { offerCode_vendorId: { offerCode: code, vendorId } },
    create: { offerCode: code, vendorId, ...data },
    update: data,
  });
  return true;
}

/** Eliberează locul doar dacă încă aparține acestei încercări de plată. */
export async function releaseOffer(db, vendorSubscriptionId, now = new Date()) {
  if (!db.subscriptionOfferClaim || !vendorSubscriptionId) return;
  try {
    await db.subscriptionOfferClaim.updateMany({
      where: { offerCode: code, vendorSubscriptionId, status: "RESERVED" },
      data: { status: "RELEASED", releasedAt: now },
    });
  } catch (error) {
    if (error?.code !== "P2021") throw error; // tabel inexistent: nu are ce elibera
  }
}

/** Prima plată confirmată cu oferta aplicată. Idempotent. */
export async function markOfferUsed(db, { vendorId, vendorSubscriptionId, stripeSubscriptionId, now = new Date() }) {
  const where = { offerCode_vendorId: { offerCode: code, vendorId } };
  const claim = await db.subscriptionOfferClaim.findUnique({ where });
  if (claim?.status === "USED") return;
  const data = { status: "USED", usedAt: now, vendorSubscriptionId, stripeSubscriptionId, releasedAt: null };
  await db.subscriptionOfferClaim.upsert({ where, create: { offerCode: code, vendorId, ...data }, update: data });
}

/** Rezervările cu termenul de plată depășit, de verificat la Stripe. */
export async function staleReservations(db, now) {
  if (!(await loadOffer(db))) return [];
  const claims = await db.subscriptionOfferClaim.findMany({ where: { offerCode: code, status: "RESERVED" } });
  const ids = claims.map((c) => c.vendorSubscriptionId).filter(Boolean);
  return db.vendorSubscription.findMany({ where: { id: { in: ids }, endAt: { lte: now } } });
}

/* ===================== Prețul unui abonament cu oferta activă ===================== */

/** `meta.offer` al abonamentului, din reducerea Stripe. Rămâne și pe Business, unde nu se aplică. */
export function offerOfSubscription(sub, idOf) {
  const discounts = [].concat(sub.discounts || [], sub.discount || []).filter((d) => d && typeof d === "object");
  const found = discounts.find((d) => idOf(d.coupon ?? d.source?.coupon) === LAUNCH_OFFER.stripeCouponId);
  return found?.end ? { code, endsAt: new Date(found.end * 1000).toISOString() } : null;
}

/** Prețul redus valabil la data `at` pentru planul și perioada date; null = preț întreg. */
export const offerPriceAt = (offer, planCode, period, at) =>
  offer && isOfferChoice(planCode, period) && new Date(offer.endsAt) > new Date(at) ? LAUNCH_OFFER.priceCents : null;

/* ===================== Admin ===================== */

function addMonths(date, months) {
  const d = new Date(date);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString();
}

export async function getOfferAdmin({ db = defaultPrisma } = {}) {
  const { planCode, period, priceCents, months, maxVendors, name } = LAUNCH_OFFER;
  const base = { terms: { name, planCode, period, priceCents, months, maxVendors } };
  if (!db.subscriptionOffer) return { ...base, ready: false };

  let claims;
  try {
    claims = await db.subscriptionOfferClaim.findMany({ where: { offerCode: code }, orderBy: { reservedAt: "asc" } });
  } catch (error) {
    if (error?.code === "P2021") return { ...base, ready: false };
    throw error;
  }
  const offer = await loadOffer(db);
  const vendors = await db.vendor.findMany({
    where: { id: { in: claims.map((c) => c.vendorId) } },
    select: { id: true, displayName: true },
  });
  const names = new Map(vendors.map((v) => [v.id, v.displayName]));
  // abonamentul legat de loc: termenul reducerii (din Stripe) și prețul lunar de acum
  const subs = await db.vendorSubscription.findMany({
    where: { id: { in: claims.map((c) => c.vendorSubscriptionId).filter(Boolean) } },
    include: { plan: { select: { code: true } } },
  });
  const subById = new Map(subs.map((s) => [s.id, s]));
  const now = new Date();
  const count = (status) => claims.filter((c) => c.status === status).length;
  const settings = { enabled: offer?.enabled ?? false, maxClaims: offer?.maxClaims ?? maxVendors, endsAt: offer?.endsAt ?? null };
  const [used, reserved] = [count("USED"), count("RESERVED")];

  return {
    ...base,
    ready: true,
    settings,
    counts: { used, reserved, free: Math.max(0, settings.maxClaims - used - reserved) },
    claims: claims.map(({ vendorId, vendorSubscriptionId, status, reservedAt, usedAt, releasedAt }) => {
      const sub = subById.get(vendorSubscriptionId);
      // termenul exact vine din reducerea Stripe; după expirarea ei Stripe nu-l mai raportează, așa că
      // se estimează din prima plată + durata ofertei (diferă cel mult cât a întârziat confirmarea plății)
      const exactEnd = status === "USED" ? sub?.meta?.offer?.endsAt ?? null : null;
      const estimatedEnd = status === "USED" && !exactEnd && usedAt ? addMonths(usedAt, LAUNCH_OFFER.months) : null;
      const offerEndsAt = exactEnd ?? estimatedEnd;
      const live = sub && ["active", "past_due", "canceled_at_period_end"].includes(sub.status) && sub.meta?.stripeStatus !== "canceled";
      const planCode = sub?.plan?.code ?? null;
      const period = sub?.meta?.period ?? null;
      const offerPrice = live ? offerPriceAt(sub.meta?.offer, planCode, period, now) : null;
      return {
        vendorId,
        vendorName: names.get(vendorId) || "Cont șters",
        status,
        reservedAt,
        usedAt,
        releasedAt,
        // beneficiar confirmat: începutul (prima plată) și finalul reducerii, prețul de acum și cel de după
        offerStartsAt: status === "USED" ? usedAt : null,
        offerEndsAt,
        offerEndsAtEstimated: Boolean(estimatedEnd),
        subscription: sub
          ? {
              status: sub.status,
              planCode,
              period,
              live: Boolean(live),
              currentPriceCents: live ? offerPrice ?? sub.meta?.priceCents ?? null : null,
              // prețul întreg al planului și perioadei de acum (Pro lunar: 149 lei)
              priceAfterOfferCents: sub.meta?.priceCents ?? null,
            }
          : null,
      };
    }),
  };
}

export async function saveOfferSettings({ db = defaultPrisma, enabled, maxClaims, endsAt, adminId }) {
  if (!db.subscriptionOffer) throw Object.assign(new Error("client Prisma negenerat"), { code: "P2021" });
  const data = { enabled, maxClaims: Math.min(maxClaims, LAUNCH_OFFER.maxVendors), endsAt, updatedById: adminId };
  await db.subscriptionOffer.upsert({ where: { code }, create: { code, ...data }, update: data });
}
