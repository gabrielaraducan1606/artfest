// backend/src/services/planServices/vendorPlanServices.js
//
// Ce vede furnizorul în dashboard, secțiunea „Magazin independent și domeniu”.
// Doar citire (plus asocierea idempotentă a solicitării cu magazinul și recuperarea solicitării
// dacă sincronizarea a rulat înaintea migrației). Beneficiile afișate „disponibile” sunt DOAR cele
// care funcționează: publicarea independentă rămâne „în pregătire” până la infrastructura ei.

import { prisma as defaultPrisma } from "../../db.js";
import { vendorDomainsView } from "../domains/domainService.js";
import { storeBuilderConfig } from "../../config/storeBuilder.js";
import { getEffectivePlan, planRights } from "../effectivePlan.js";
import { CONTACT_TEXT, OPEN_DOMAIN_STATUSES, PAID_LIVE_STATUSES, withPlanServiceTables } from "./common.js";
import { associatePendingStores, eligibleStores, ensureFirstDomainRequest, isEligiblePaidRow } from "./domainRequests.js";
import { dispatchPlanServiceEvent } from "./planServiceNotifications.js";
import { vendorMeetingView } from "./vendorMeetings.js";

export { CONTACT_TEXT };

export const DOMAIN_STATUS_LABELS = Object.freeze({
  OPEN: "Te vom contacta pentru alegerea domeniului",
  IN_PROGRESS: "Domeniul este în verificare și configurare",
  COMPLETED: "Domeniul este configurat",
  CANCELLED: "Solicitare închisă",
});

/*
 * Beneficiile planurilor plătite care FUNCȚIONEAZĂ azi (verificate în cod). Restul apar
 * „în pregătire”, cu aceeași sursă de adevăr ca prezentarea comercială.
 */
function availableBenefits({ effective, storeBuilder, rights = {} }) {
  const pct = (bps) => `${(bps / 100).toLocaleString("ro-RO", { maximumFractionDigits: 2 })}%`;
  // politica unică: un singur procent, indiferent de proveniența comenzii
  // politica pe canal: procentul marketplace + procentul pe domeniul propriu
  // politica finală: 0% pe ambele canale -> un singur beneficiu, „0% comision Artfest din vânzări”
  const zeroEverywhere = effective.commissionByChannel && effective.artfestOrdersBps === 0 && effective.ownOrdersBps === 0;
  const commission = zeroEverywhere
    ? ["0% comision Artfest din vânzări, în Artfest Marketplace și pe domeniul propriu"]
    : effective.commissionByChannel
    ? [
        `Comision ${pct(effective.artfestOrdersBps)} la vânzările din Artfest Marketplace`,
        `Comision ${pct(effective.ownOrdersBps)} la vânzările de pe domeniul propriu`,
      ]
    : effective.commissionFlat
    ? [`${pct(effective.artfestOrdersBps)} comision Artfest din vânzări`]
    : [
        `Comision ${pct(effective.artfestOrdersBps)} la comenzile aduse de Artfest`,
        `Comision ${pct(effective.ownOrdersBps)} la comenzile proprii eligibile`,
      ];
  const available = [
    ...commission,
    "Configurarea domeniului propriu .ro, cu sprijinul echipei Artfest",
  ];
  const preparing = [];
  if (storeBuilder.enabled) {
    available.push("Editorul magazinului independent, cu șablonul standard inclus");
    available.push("Personalizarea culorilor, fonturilor, imaginilor și secțiunilor");
    available.push("Categorii și meniuri proprii");
  } else preparing.push("Editorul magazinului independent");
  // publicarea: disponibilă doar cu editorul pornit ȘI dreptul efectiv al planului (aceeași regulă ca publicarea)
  if (storeBuilder.enabled && rights.canPublishOwnStore === true) available.push("Publicarea magazinului independent pe domeniul propriu, cu găzduire inclusă");
  else preparing.push("Publicarea magazinului independent pe domeniul propriu");
  return { available, preparing };
}

/** Recuperează solicitarea dacă abonamentul plătit există, dar solicitarea lipsește. */
async function ensureForVendor(db, vendorId, now, deps) {
  const rows = await db.vendorSubscription.findMany({
    where: { vendorId, stripeSubscriptionId: { not: null }, status: { in: PAID_LIVE_STATUSES } },
    include: { plan: true },
    orderBy: { startAt: "desc" },
    take: 5,
  });
  const row = rows.find(isEligiblePaidRow);
  if (!row) return;
  const result = await ensureFirstDomainRequest({ db, row, now });
  if (result.created) await dispatchPlanServiceEvent({ db, kind: "admin_domain_request", refId: result.request.id, vendorId, now, deps });
}

export async function getVendorPlanServices({ db = defaultPrisma, vendorId, now = new Date(), env = process.env, deps = {} }) {
  const effective = await getEffectivePlan(vendorId, { db, now });
  const rights = planRights(effective);
  const storeBuilder = storeBuilderConfig(env);
  const base = {
    plan: { code: effective.planCode, name: effective.planName, isPaidPlan: rights.isPaidPlan, inGrace: rights.inGrace },
    contactText: CONTACT_TEXT,
    storeBuilder: { enabled: storeBuilder.enabled, publishAvailable: false },
    benefits: rights.isPaidPlan ? availableBenefits({ effective, storeBuilder, rights }) : null,
  };

  try {
    return await withPlanServiceTables(db, async () => {
      if (rights.isPaidPlan) await ensureForVendor(db, vendorId, now, deps);
      await associatePendingStores({ db, vendorId });

      const [requests, meetings, stores] = await Promise.all([
        db.vendorDomainRequest.findMany({
          where: { vendorId },
          orderBy: { slot: "asc" },
          include: { service: { select: { id: true, profile: { select: { displayName: true } } } } },
        }),
        db.vendorMeeting.findMany({ where: { vendorId }, orderBy: { startsAt: "desc" }, take: 10 }),
        eligibleStores(db, vendorId),
      ]);

      const active = meetings.find((m) => m.status === "SCHEDULED") || null;
      const openRequest = requests.find((r) => OPEN_DOMAIN_STATUSES.includes(r.status)) || null;

      return {
        ...base,
        available: true,
        hasStore: stores.length > 0,
        // „Am deja un domeniu”: magazinele pentru care se poate indica un domeniu existent
        existingDomainStores: rights.isPaidPlan ? stores.map((st) => ({ id: st.id, name: st.profile?.displayName || "Magazin" })) : [],
        domainRequests: requests.map((r) => ({
          id: r.id,
          slot: r.slot,
          status: r.status,
          statusLabel: DOMAIN_STATUS_LABELS[r.status],
          preferredDomain: r.preferredDomain,
          ownedByVendor: r.source === "vendor_existing",
          configuredDomain: r.status === "COMPLETED" ? r.configuredDomain : null,
          store: r.service ? { id: r.service.id, name: r.service.profile?.displayName || null } : null,
          createdAt: r.createdAt,
        })),
        meeting: vendorMeetingView(active),
        meetingIsPast: Boolean(active && active.startsAt <= now),
        history: meetings.filter((m) => m !== active).slice(0, 5).map(vendorMeetingView),
        canSchedule: rights.isPaidPlan && Boolean(openRequest) && !active,
        // starea tehnică a domeniilor (doar citire; nu depinde de API-uri externe: datele ultimei verificări)
        domains: await vendorDomainsView({ db, vendorId, env, now }).catch((error) => {
          console.error("[plan-services] domains view", { code: error?.code, message: error?.message });
          return [];
        }),
        defaultPhone: await defaultPhone(db, vendorId),
      };
    });
  } catch (error) {
    if (error?.code === "plan_services_unavailable") return { ...base, available: false, domainRequests: [], meeting: null, history: [], canSchedule: false };
    throw error;
  }
}

/** Telefonul precompletat în formular: profil vânzător, apoi date de facturare, apoi cont. */
export async function defaultPhone(db, vendorId) {
  const vendor = await db.vendor.findUnique({
    where: { id: vendorId },
    select: { phone: true, user: { select: { phone: true } }, billing: { select: { phone: true } } },
  });
  return vendor?.phone || vendor?.billing?.phone || vendor?.user?.phone || "";
}
