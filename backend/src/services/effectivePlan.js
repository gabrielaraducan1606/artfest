// backend/src/services/effectivePlan.js
//
// Planul EFECTIV al unui vendor la un moment dat - SURSĂ UNICĂ pentru comision
// (COD + CARD), limite și afișare. Doar citește: nu creează și nu modifică abonamente,
// deci rezultatul nu depinde de logarea vendorului.
//
// Reguli:
//  - contează doar un abonament cu perioada validă: active sau canceled_at_period_end
//    (anulat, dar plătit până la endAt), ori cu trial în curs (inclusiv acordat din Admin
//    unui abonament închis: endAt e prelungit odată cu trialul);
//  - reînnoire neplătită (sau încă în curs de încasare) a unui abonament Stripe plătit anterior:
//    beneficiile rămân 3 zile după endAt = finalul ultimei perioade plătite. Termenul e fix,
//    nu depinde de numărul încercărilor de plată și nici de vreun job;
//  - unpaid / pending / expired / canceled -> nu dau drepturi de plan plătit;
//  - niciun abonament valid -> Basic. Niciodată „ultimul abonament” și niciodată 0%;
//  - un plan plătit valid are prioritate față de un Basic valid în paralel.
//
// Comenzile ISTORICE (fără snapshot; se cer cu `at` = data comenzii) NU trec pe regulile de mai
// sus: fără abonament valid atunci, rămâne regula de la momentul lor - ultimul abonament existent,
// cu procentul salvat pe plan, iar fără niciun abonament 0%. Regula „altfel Basic 12%” e doar
// pentru comenzile noi.
//
// Politica de comision (services/commissionPolicy.js): pentru comenzile NOI procentele vin din politica
// în vigoare acum - cea actuală (după proveniență, procentele rândului de plan) sau, după data de
// intrare în vigoare salvată pe planul Basic, cea nouă (procent unic pe plan). Comenzile istorice
// (cu `at`) rămân întotdeauna pe regula de la data lor.

import { prisma as defaultPrisma } from "../db.js";
import { PLAN_COMMISSIONS, SUBSCRIPTION_PLAN_DEFINITIONS } from "../config/subscriptionPlans.js";
import { ratesUnderPolicy, resolveCommissionPolicy } from "./commissionPolicy.js";

const BASIC_CODE = "basic";
const LIVE_STATUSES = ["active", "canceled_at_period_end"];
const CLOSED_STATUSES = ["canceled", "expired"];
const RENEWING_STATUSES = ["active", "past_due"]; // anularea voluntară nu are grație

export const GRACE_DAYS = 3;
const GRACE_MS = GRACE_DAYS * 24 * 60 * 60 * 1000;
const BASIC_FROM_CONFIG = SUBSCRIPTION_PLAN_DEFINITIONS.find((p) => p.code === BASIC_CODE);

/** Filtrul Prisma pentru abonamentul valid ACUM (aceeași regulă ca mai jos). */
export function currentSubscriptionWhere(vendorId, now = new Date()) {
  return {
    vendorId,
    OR: [
      { status: { in: LIVE_STATUSES }, endAt: { gt: now } },
      { status: { in: LIVE_STATUSES }, trialEndsAt: { gt: now } },
      { status: { in: CLOSED_STATUSES }, trialEndsAt: { gt: now }, endAt: { gt: now } },
      {
        status: { in: RENEWING_STATUSES },
        stripeSubscriptionId: { not: null },
        endAt: { gt: new Date(now.getTime() - GRACE_MS), lte: now },
      },
    ],
  };
}

export const graceEndsAt = (sub) => new Date(new Date(sub.endAt).getTime() + GRACE_MS);

/** Perioada plătită a trecut, reînnoirea nu e încasată, dar beneficiile încă se păstrează. */
export function isInGrace(sub, now = new Date()) {
  return Boolean(
    sub?.stripeSubscriptionId &&
      RENEWING_STATUSES.includes(sub.status) &&
      new Date(sub.endAt) <= now &&
      graceEndsAt(sub) > now
  );
}

const ms = (value) => (value ? new Date(value).getTime() : null);
const isBps = (value) => Number.isInteger(value) && value >= 0 && value <= 10000;

/*
 * Pentru un moment TRECUT (comenzi fără snapshot) statusul de azi nu spune singur ce era
 * atunci, deci se acceptă și abonamentele închise între timp, dacă perioada acoperă momentul.
 */
export function isSubscriptionValidAt(sub, at, now = new Date()) {
  const t = ms(at);
  if (ms(sub?.startAt) > t) return false;

  const paidPeriod = ms(sub?.endAt) > t;

  const trial = ms(sub?.trialEndsAt) > t;

  // doar pentru „acum”: comenzile vechi fără snapshot își păstrează regula de dinainte
  if (t >= ms(now) && isInGrace(sub, new Date(t))) return true;
  if (LIVE_STATUSES.includes(sub?.status)) return paidPeriod || trial;
  if (CLOSED_STATUSES.includes(sub?.status) && trial && paidPeriod) return true;
  if (t >= ms(now) || !paidPeriod) return false;

  // închis între timp; un checkout Stripe abandonat (fără abonament Stripe) nu a fost niciodată activ
  if (CLOSED_STATUSES.includes(sub.status)) {
    return Boolean(sub.stripeSubscriptionId) || sub.plan?.code === BASIC_CODE;
  }
  // plata a eșuat DUPĂ momentul cerut
  if (sub.status === "past_due" || sub.status === "unpaid") return ms(sub.updatedAt) > t;

  return false;
}

function pickSubscription(subscriptions, at, now) {
  const isPaid = (s) => (s.plan.code === BASIC_CODE ? 0 : 1);
  return (
    subscriptions
      .filter((s) => s?.plan && isSubscriptionValidAt(s, at, now))
      .sort(
        (a, b) =>
          isPaid(b) - isPaid(a) ||
          ms(b.startAt) - ms(a.startAt) ||
          ms(b.createdAt) - ms(a.createdAt)
      )[0] || null
  );
}

/*
 * Comisioanele unui rând SubscriptionPlan. Rândul din DB păstrează termenii cu care a fost
 * contractat (planurile vechi sunt arhivate de seed, nu rescrise), deci are prioritate.
 *  - 0% se acceptă doar dacă e declarat explicit în meta.commissions; commissionBps are
 *    DEFAULT 0 în schemă, deci un 0 singur poate fi o omisiune -> valoarea din config;
 *  - planurile fără ownOrdersBps (Basic și cele istorice) au regula existentă: 5%.
 */
export function planCommissionRates(plan) {
  const declared = plan?.meta?.commissions || {};
  const fromConfig = PLAN_COMMISSIONS[plan?.code] || PLAN_COMMISSIONS.basic;
  const stored = plan?.commissionBps;

  return {
    artfestOrdersBps:
      isBps(stored) && (stored > 0 || declared.productsBps === 0) ? stored : fromConfig.artfestOrdersBps,
    ownOrdersBps: isBps(declared.ownOrdersBps) ? declared.ownOrdersBps : PLAN_COMMISSIONS.basic.ownOrdersBps,
  };
}

function toEffectivePlan(subscription, basicPlan, now) {
  const plan = subscription?.plan || basicPlan || BASIC_FROM_CONFIG;
  // fără planul Basic din DB (sau pentru comenzile istorice) nu există activare -> politica actuală
  const policy = resolveCommissionPolicy(basicPlan, now || new Date());
  return {
    plan,
    planId: plan.id || null,
    planCode: plan.code,
    planName: plan.name || plan.code,
    planTermsVersion: plan.meta?.termsVersion || null,
    subscriptionId: subscription?.id || null,
    subscription: subscription || null,
    inGrace: Boolean(now && isInGrace(subscription, now)),
    commissionPolicy: policy,
    commissionPolicyVersion: policy.version,
    commissionFlat: policy.flat,
    ...ratesUnderPolicy(policy, plan.code, planCommissionRates(plan)),
  };
}

// regula de dinainte de snapshot, evaluată la data comenzii
function toHistoricalPlan(subscriptions, at, now) {
  const createdAt = (s) => ms(s.createdAt) ?? ms(s.startAt) ?? 0;
  const subscription =
    pickSubscription(subscriptions, at, now) ||
    subscriptions.filter((s) => s?.plan && createdAt(s) <= ms(at)).sort((a, b) => createdAt(b) - createdAt(a))[0] ||
    null;

  if (!subscription) {
    return {
      ...toEffectivePlan(null, { code: BASIC_CODE, name: "Basic", commissionBps: 0 }),
      artfestOrdersBps: 0,
      isHistoricalWithoutPlan: true,
    };
  }

  const stored = subscription.plan.commissionBps;
  return { ...toEffectivePlan(subscription), artfestOrdersBps: isBps(stored) ? stored : 0 };
}

/**
 * Istoricul de abonamente al mai multor vendori, citit o singură dată.
 * @returns {Promise<(vendorId: string, at?: Date) => object>} planul efectiv acum sau, cu `at`, al unei comenzi istorice
 */
export async function loadEffectivePlanResolver(vendorIds, { db = defaultPrisma, now = new Date() } = {}) {
  const ids = [...new Set(vendorIds.filter(Boolean).map(String))];

  const [subscriptions, basicPlan] = await Promise.all([
    ids.length
      ? db.vendorSubscription.findMany({ where: { vendorId: { in: ids } }, include: { plan: true } })
      : [],
    db.subscriptionPlan.findUnique({ where: { code: BASIC_CODE } }),
  ]);

  return (vendorId, at) => {
    const own = subscriptions.filter((s) => String(s.vendorId) === String(vendorId));
    return at ? toHistoricalPlan(own, at, now) : toEffectivePlan(pickSubscription(own, now, now), basicPlan, now);
  };
}

export async function getEffectivePlan(vendorId, { at, db = defaultPrisma, now } = {}) {
  const planAt = await loadEffectivePlanResolver([vendorId], { db, now });
  return planAt(vendorId, at);
}

/** Compatibilitate: rândul SubscriptionPlan efectiv acum, cu comisionul deja validat. */
export async function getActivePlanForVendor(vendorId) {
  const effective = await getEffectivePlan(vendorId);
  return { ...effective.plan, commissionBps: effective.artfestOrdersBps };
}

/*
 * Drepturile planului efectiv, pentru funcțiile rezervate planurilor plătite (Store Builder).
 * Citește DOAR meta.capabilities = ce funcționează; meta.plannedBenefits nu dă drepturi.
 * Cât timp ownStorefront nu e în capabilities, publicarea rămâne refuzată pentru oricine.
 */
export function planRights(effective) {
  const isPaidPlan = Boolean(effective.subscription) && effective.planCode !== BASIC_CODE;
  return {
    planCode: effective.planCode,
    isPaidPlan,
    inGrace: effective.inGrace,
    canPublishOwnStore: isPaidPlan && effective.plan?.meta?.capabilities?.ownStorefront === true,
    canUsePremiumTemplates: isPaidPlan && effective.plan?.meta?.capabilities?.premiumTemplates === true,
    // white-label (Business, beneficiu PLANIFICAT): doar când va fi trecut în capabilities; azi niciun plan
    canRemovePlatformCredit: isPaidPlan && effective.plan?.meta?.capabilities?.whiteLabel === true,
  };
}
