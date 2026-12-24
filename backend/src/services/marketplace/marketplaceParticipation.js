// backend/src/services/marketplace/marketplaceParticipation.js
//
// „Canale de vânzare”: PREFERINȚA furnizorului de a participa sau nu în marketplace, PER MAGAZIN
// (VendorService.marketplaceOptOut). Separată de decizia Admin (marketplaceStatus), pe care furnizorul NU o
// poate schimba; vizibilitatea = ELIGIBLE ȘI participă (lib/marketplaceVisibility.js, sursa unică).
//
// Reguli (validate DOAR aici, pe server):
//   - renunțarea la marketplace: doar Pro / Business plătit (activ sau în grație), doar pentru un magazin
//     ELIGIBLE care participă acum; INDEPENDENT_ONLY / PENDING_REVIEW nu au ce dezactiva (nu apar oricum);
//   - revenirea în marketplace: orice plan (inclusiv Basic - „Continuă să vinzi gratuit pe Artfest”), doar
//     pentru un magazin ELIGIBLE; un magazin neeligibil nu poate fi activat de furnizor;
//   - dacă magazinul are servicii active legate de prezența în marketplace (Produsul zilei / Artizanul
//     săptămânii, campanii, colaborări Creators, reclame), renunțarea e REFUZATĂ cu lista lor: decizia se ia
//     separat, cu echipa Artfest; nimic nu se modifică automat;
//   - preferința NU se schimbă la schimbarea planului (downgrade / anulare): un magazin retras nu revine
//     singur în marketplace;
//   - comenzile plasate, comisioanele fixate, produsele, categoriile, designul și Store Builder nu sunt atinse.
// Fiecare schimbare: istoric (MarketplaceEligibilityEvent) + golirea cache-urilor publice.

import { prisma as defaultPrisma } from "../../db.js";
import {
  marketplaceFieldsSupported,
  marketplaceOptOutSupported,
  notifyMarketplaceVisibilityChange,
} from "../../lib/marketplaceVisibility.js";
import { getEffectivePlan, planRights } from "../effectivePlan.js";

export const PARTICIPATION_ACTION = "store_marketplace_participation";

export class MarketplaceParticipationError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const PAID_PLANS = new Set(["pro", "business"]);
const basePlan = (code) => String(code || "basic").split("_legacy_")[0];

/** Planul permite RENUNȚAREA la marketplace (Pro / Business plătit, activ sau în grație). */
export function canChooseMarketplace(rights) {
  return Boolean(rights?.isPaidPlan) && PAID_PLANS.has(basePlan(rights.planCode));
}

/**
 * Starea unui magazin, pentru interfață (pur).
 * @returns {{ inMarketplace, optedOut, eligible, canOptOut, canOptIn, reason }}
 */
export function participationState(service, rights) {
  const eligible = service.marketplaceStatus === "ELIGIBLE";
  const optedOut = service.marketplaceOptOut === true;
  const live = service.isActive === true && service.status === "ACTIVE";
  let reason = null;
  if (!eligible) reason = service.marketplaceStatus === "PENDING_REVIEW" ? "pending_review" : "not_eligible";
  else if (!optedOut && !canChooseMarketplace(rights)) reason = "plan_required";
  return {
    eligible,
    optedOut,
    inMarketplace: eligible && !optedOut && live,
    canOptOut: eligible && !optedOut && canChooseMarketplace(rights),
    canOptIn: eligible && optedOut,
    reason,
  };
}

/**
 * Ce depinde EFECTIV, acum, de prezența magazinului în marketplace. Doar citire; nu oprește și nu modifică nimic.
 * Contează doar ce e în curs sau programat: campaniile / reclamele expirate sau inactive, colaborările
 * finalizate / anulate / refuzate și promoțiile încheiate NU blochează retragerea.
 * Model lipsă din client sau tabel lipsă = nimic de raportat pentru el; orice altă eroare oprește retragerea.
 * @returns {Promise<Array<{ type: string, id: string, label: string, endsAt: Date | null }>>}
 */
export const ACTIVE_COLLAB_STATUSES = ["ACCEPTED", "IN_PROGRESS", "CONTENT_SUBMITTED"];
const MAX_LISTED = 20;
const HOMEPAGE_LABELS = { PRODUCT_OF_DAY: "Produsul zilei", ARTISAN_OF_WEEK: "Artizanul săptămânii" };

export async function marketplaceDependencies({ db = defaultPrisma, service, now = new Date() }) {
  const out = [];
  const collect = async (type, model, run) => {
    if (typeof db[model]?.findMany !== "function") return;
    try {
      for (const row of await run(db[model])) out.push({ type, ...row });
    } catch (error) {
      if (!["P2021", "P2022"].includes(error?.code)) throw error;
    }
  };
  const productIds = (await db.product.findMany({ where: { serviceId: service.id }, select: { id: true } })).map((p) => p.id);
  const inStore = { some: { productId: { in: productIds } } };
  const notEnded = (field) => ({ OR: [{ [field]: null }, { [field]: { gt: now } }] });
  const take = MAX_LISTED;

  await Promise.all([
    // Produsul zilei / Artizanul săptămânii, în curs sau programate
    collect("homepage_feature", "homepageFeature", async (m) =>
      (
        await m.findMany({
          where: { endsAt: { gt: now }, OR: [{ serviceId: service.id }, { productId: { in: productIds } }] },
          select: { id: true, type: true, startsAt: true, endsAt: true },
          orderBy: { startsAt: "asc" },
          take,
        })
      ).map((r) => ({ id: r.id, label: HOMEPAGE_LABELS[r.type] || "Promovare pe pagina principală", startsAt: r.startsAt, endsAt: r.endsAt }))
    ),
    // campaniile furnizorului, active și neîncheiate, cu produse din acest magazin
    collect("vendor_campaign", "vendorCampaign", async (m) =>
      (
        await m.findMany({
          where: { vendorId: service.vendorId, isActive: true, ...notEnded("endsAt"), products: inStore },
          select: { id: true, name: true, endsAt: true },
          take,
        })
      ).map((r) => ({ id: r.id, label: r.name, endsAt: r.endsAt }))
    ),
    // promoțiile Artfest (colecții cu reducere) active și neîncheiate, cu produse din acest magazin
    collect("artfest_promotion", "collection", async (m) =>
      (
        await m.findMany({
          where: { isActive: true, promoEnabled: true, ...notEnded("promoEndsAt"), items: inStore },
          select: { id: true, title: true, promoEndsAt: true },
          take,
        })
      ).map((r) => ({ id: r.id, label: r.title, endsAt: r.promoEndsAt }))
    ),
    // colaborările Artfest Creators în desfășurare (acceptate, în lucru, conținut trimis)
    collect("creator_collaboration", "creatorCollaboration", async (m) =>
      (
        await m.findMany({
          where: { vendorId: service.vendorId, status: { in: ACTIVE_COLLAB_STATUSES }, products: inStore },
          select: { id: true, status: true, publishBy: true, profile: { select: { displayName: true, slug: true } } },
          take,
        })
      ).map((r) => ({ id: r.id, label: `Colaborare cu ${r.profile?.displayName || r.profile?.slug || "un creator"}`, endsAt: r.publishBy || null }))
    ),
    // colecțiile active ale influencerilor care promovează produse din acest magazin
    collect("influencer_collection", "influencerCollection", async (m) =>
      (
        await m.findMany({
          where: { isActive: true, items: inStore },
          select: { id: true, title: true, influencer: { select: { displayName: true } } },
          take,
        })
      ).map((r) => ({ id: r.id, label: r.influencer?.displayName ? `${r.title} (${r.influencer.displayName})` : r.title, endsAt: null }))
    ),
    // reclamele Artfest active și neîncheiate care trimit spre profilul sau produsele acestui magazin
    collect("ad", "ad", async (m) => {
      const targets = [
        ...(service.slug ? [`/magazin/${service.slug}`] : []),
        ...productIds.slice(0, 500).map((id) => `/produs/${id}`),
      ];
      if (!targets.length) return [];
      return (
        await m.findMany({
          where: { isActive: true, AND: [notEnded("endAt"), { OR: targets.map((t) => ({ ctaUrl: { contains: t } })) }] },
          select: { id: true, title: true, placement: true, endAt: true },
          take,
        })
      ).map((r) => ({ id: r.id, label: r.title || `Reclamă (${r.placement})`, endsAt: r.endAt }));
    }),
  ]);
  return out;
}

const SERVICE_SELECT = {
  id: true,
  vendorId: true,
  isActive: true,
  status: true,
  marketplaceStatus: true,
  marketplaceOptOut: true,
  marketplaceOptOutChangedAt: true,
  profile: { select: { displayName: true, slug: true } },
};

function requireSupported() {
  if (!marketplaceFieldsSupported() || !marketplaceOptOutSupported()) {
    throw new MarketplaceParticipationError(
      503,
      "participation_unavailable",
      "Alegerea canalelor de vânzare nu este încă disponibilă (migrația bazei de date nu este aplicată)."
    );
  }
}

/** Magazinele de produse ale furnizorului, cu starea fiecăruia (pentru „Canale de vânzare”). */
export async function listSalesChannels({ db = defaultPrisma, vendorId, now = new Date(), effective = null }) {
  const plan = effective || (await getEffectivePlan(vendorId, { db, now }));
  const rights = planRights(plan);
  const commission = {
    byChannel: Boolean(plan.commissionByChannel),
    marketplaceBps: plan.artfestOrdersBps,
    ownStoreBps: plan.commissionByChannel ? plan.ownOrdersBps : null,
    policyVersion: plan.commissionPolicyVersion || null,
  };
  if (!marketplaceFieldsSupported() || !marketplaceOptOutSupported()) {
    return { supported: false, planCode: rights.planCode, canChoose: canChooseMarketplace(rights), commission, stores: [] };
  }
  const rows = await db.vendorService.findMany({
    where: { vendorId: String(vendorId), type: { is: { code: "products" } } },
    select: SERVICE_SELECT,
    orderBy: { createdAt: "asc" },
  });
  return {
    supported: true,
    planCode: rights.planCode,
    canChoose: canChooseMarketplace(rights),
    commission,
    stores: rows.map((s) => ({
      id: s.id,
      name: s.profile?.displayName || "Magazin",
      slug: s.profile?.slug || null,
      marketplaceStatus: s.marketplaceStatus,
      optedOutAt: s.marketplaceOptOutChangedAt,
      ...participationState(s, rights),
    })),
  };
}

/**
 * Schimbă participarea unui magazin propriu. participate: true = revine în marketplace; false = renunță.
 * @returns {{ serviceId, participate, changed: boolean }}
 */
export async function setMarketplaceParticipation({
  db = defaultPrisma,
  vendorId,
  userId,
  serviceId,
  participate,
  now = new Date(),
  effective = null,
}) {
  requireSupported();
  if (typeof participate !== "boolean") {
    throw new MarketplaceParticipationError(400, "invalid_choice", "Alege dacă magazinul participă sau nu în marketplace.");
  }
  const service = await db.vendorService.findFirst({
    where: { id: String(serviceId || ""), vendorId: String(vendorId), type: { is: { code: "products" } } },
    select: SERVICE_SELECT,
  });
  if (!service) throw new MarketplaceParticipationError(404, "store_not_found", "Magazinul nu a fost găsit.");

  const rights = planRights(effective || (await getEffectivePlan(vendorId, { db, now })));
  const state = participationState(service, rights);
  const wantOptOut = !participate;
  if (service.marketplaceOptOut === wantOptOut) return { serviceId: service.id, participate, changed: false };

  if (!state.eligible) {
    throw new MarketplaceParticipationError(
      409,
      "not_eligible",
      "Magazinul nu este eligibil pentru marketplace; eligibilitatea o stabilește echipa Artfest."
    );
  }
  if (wantOptOut) {
    if (!canChooseMarketplace(rights)) {
      throw new MarketplaceParticipationError(403, "plan_required", "Alegerea canalelor de vânzare este disponibilă cu Pro sau Business.");
    }
    const dependencies = await marketplaceDependencies({
      db,
      service: { id: service.id, vendorId: service.vendorId, slug: service.profile?.slug },
      now,
    });
    if (dependencies.length) {
      throw new MarketplaceParticipationError(
        409,
        "marketplace_dependencies",
        "Magazinul nu poate fi retras acum: are promovări sau colaborări în curs care se bazează pe prezența lui în Artfest Marketplace. Nu le oprim și nu le modificăm automat; contactează echipa Artfest ca să stabilim împreună pașii.",
        { dependencies }
      );
    }
  }

  await db.$transaction(async (tx) => {
    // condiționat de valoarea citită: o schimbare concurentă nu e suprascrisă în tăcere
    const { count } = await tx.vendorService.updateMany({
      where: { id: service.id, vendorId: service.vendorId, marketplaceOptOut: service.marketplaceOptOut },
      data: { marketplaceOptOut: wantOptOut, marketplaceOptOutChangedAt: now, marketplaceOptOutChangedById: userId || null },
    });
    if (count !== 1) {
      throw new MarketplaceParticipationError(409, "concurrent_change", "Alegerea a fost schimbată între timp. Reîncarcă pagina.");
    }
    await tx.marketplaceEligibilityEvent.create({
      data: {
        vendorId: service.vendorId,
        serviceId: service.id,
        action: PARTICIPATION_ACTION,
        fromValue: service.marketplaceOptOut ? "OPTED_OUT" : "PARTICIPATING",
        toValue: wantOptOut ? "OPTED_OUT" : "PARTICIPATING",
        reason: wantOptOut ? "Furnizorul a ales să nu participe în marketplace." : "Furnizorul a ales să participe în marketplace.",
        actorUserId: userId || null,
        actorRole: "VENDOR",
        details: { planCode: rights.planCode },
        createdAt: now,
      },
    });
  });

  notifyMarketplaceVisibilityChange({ serviceId: service.id, vendorId: service.vendorId, optOut: wantOptOut });
  return { serviceId: service.id, participate, changed: true };
}
