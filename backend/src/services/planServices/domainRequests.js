// backend/src/services/planServices/domainRequests.js
//
// Solicitările de domeniu incluse în Pro / Business.
//
// Reguli (docs/abonamente-domenii.md, decizii 2026-12-09):
//  - se creează AUTOMAT după prima plată confirmată de Stripe a unui abonament Pro/Business
//    (meta.lastPaidInvoiceId scris de payments/stripeSubscriptionSync.js), nu la întoarcerea
//    din Checkout;
//  - una singură automat (slot 1), unic pe (vendorId, slot): webhookurile repetate, reînnoirile,
//    reîncercările, schimbările de plan și reactivările nu creează alta. Reactivarea nu dă domeniu nou;
//  - Business poate avea maximum 3 (câte unul pe magazin eligibil), dar acordarea progresivă e în
//    analiză: sloturile 2-3 le adaugă DOAR Admin, manual. Nicio regulă comercială nouă automată;
//  - solicitarea se leagă de magazinul eligibil; dacă nu există încă, rămâne fără magazin și se
//    asociază ulterior (associatePendingStores);
//  - nu cumpără și nu rezervă domenii. Domeniul aparține furnizorului.

import { prisma as defaultPrisma } from "../../db.js";
import { EXISTING_DOMAIN_SOURCE } from "../domains/domainService.js";
import { loadEffectivePlanResolver, planRights } from "../effectivePlan.js";
import {
  MAX_DOMAINS_BY_PLAN,
  OPEN_DOMAIN_STATUSES,
  PAID_LIVE_STATUSES,
  PAID_PLAN_CODES,
  PlanServiceError,
  isP2002,
  normalizeDomain,
  withPlanServiceTables,
} from "./common.js";
import { dispatchPlanServiceEvent } from "./planServiceNotifications.js";
import { normalizeDomainHostname } from "../domains/domainRules.js";

const STORE_TYPE_CODE = "products";

/** Magazinele eligibile ale furnizorului (tip „products”), cele mai vechi primele. */
async function eligibleStores(db, vendorId) {
  return db.vendorService.findMany({
    where: { vendorId, type: { is: { code: STORE_TYPE_CODE } } },
    orderBy: { createdAt: "asc" },
    select: { id: true, createdAt: true, profile: { select: { displayName: true, slug: true } } },
  });
}

/** Primul magazin eligibil care nu are deja un domeniu asociat. */
async function freeStoreId(db, vendorId) {
  const stores = await eligibleStores(db, vendorId);
  if (!stores.length) return null;
  const taken = await db.vendorDomainRequest.findMany({
    where: { vendorId, serviceId: { in: stores.map((s) => s.id) } },
    select: { serviceId: true },
  });
  const used = new Set(taken.map((t) => t.serviceId));
  return stores.find((s) => !used.has(s.id))?.id ?? null;
}

export function isEligiblePaidRow(row) {
  return Boolean(
    row &&
      PAID_PLAN_CODES.includes(row.plan?.code ?? row.meta?.planCode) &&
      row.stripeSubscriptionId &&
      row.meta?.lastPaidInvoiceId &&
      PAID_LIVE_STATUSES.includes(row.status)
  );
}

/**
 * Apelat după fiecare sincronizare a unui abonament Stripe. Idempotent.
 * NU aruncă: o eroare aici nu trebuie să blocheze sincronizarea plății (se reia la următoarea
 * sincronizare, la deschiderea dashboardului sau din Admin).
 * @returns {Promise<{ created: boolean, request: object | null }>}
 */
export async function onSubscriptionSynced({ db = defaultPrisma, row, now = new Date(), deps = {} } = {}) {
  try {
    if (!db?.vendorDomainRequest || !isEligiblePaidRow(row)) return { created: false, request: null };
    const result = await ensureFirstDomainRequest({ db, row, now });
    // bun venit o singură dată per abonament plătit (și la un abonament nou după anulare)
    await dispatchPlanServiceEvent({ db, kind: "subscription_welcome", refId: row.id, vendorId: row.vendorId, now, deps });
    if (result.created) {
      await dispatchPlanServiceEvent({ db, kind: "admin_domain_request", refId: result.request.id, vendorId: row.vendorId, now, deps });
    }
    return result;
  } catch (error) {
    if (error?.code !== "P2021" && error?.code !== "P2022") {
      console.error("[plan services] solicitarea de domeniu nu a fost procesată", {
        vendorSubscriptionId: row?.id,
        code: error?.code,
        message: error?.message,
      });
    }
    return { created: false, request: null, error: error?.code || "failed" };
  }
}

/** Solicitarea automată (slot 1). Al doilea apel, din orice motiv, o întoarce pe cea existentă. */
export async function ensureFirstDomainRequest({ db = defaultPrisma, row, now = new Date() }) {
  const existing = await db.vendorDomainRequest.findUnique({ where: { vendorId_slot: { vendorId: row.vendorId, slot: 1 } } });
  if (existing) {
    if (!existing.serviceId) await associatePendingStores({ db, vendorId: row.vendorId });
    return { created: false, request: existing };
  }

  try {
    const request = await db.vendorDomainRequest.create({
      data: {
        vendorId: row.vendorId,
        slot: 1,
        serviceId: await freeStoreId(db, row.vendorId),
        vendorSubscriptionId: row.id,
        stripeSubscriptionId: row.stripeSubscriptionId,
        planCode: row.plan?.code ?? row.meta?.planCode,
        source: "first_payment",
        triggerInvoiceId: row.meta.lastPaidInvoiceId,
        createdAt: now,
      },
    });
    return { created: true, request };
  } catch (error) {
    if (!isP2002(error)) throw error;
    // creată în paralel (webhook duplicat) sau magazinul tocmai a fost luat: o recitim
    const again = await db.vendorDomainRequest.findUnique({ where: { vendorId_slot: { vendorId: row.vendorId, slot: 1 } } });
    if (again) return { created: false, request: again };
    throw error;
  }
}

/** Leagă solicitările fără magazin de primul magazin eligibil liber. Idempotent. */
export async function associatePendingStores({ db = defaultPrisma, vendorId }) {
  const pending = await db.vendorDomainRequest.findMany({
    where: { vendorId, serviceId: null, status: { in: OPEN_DOMAIN_STATUSES } },
    orderBy: { slot: "asc" },
  });
  let linked = 0;
  for (const request of pending) {
    const serviceId = await freeStoreId(db, vendorId);
    if (!serviceId) break;
    try {
      const { count } = await db.vendorDomainRequest.updateMany({ where: { id: request.id, serviceId: null }, data: { serviceId } });
      linked += count;
    } catch (error) {
      if (!isP2002(error)) throw error; // magazinul a fost luat între timp; reîncercăm la următorul apel
    }
  }
  return linked;
}

/**
 * Recuperare: abonamentele plătite eligibile fără solicitare (ex. sincronizare făcută înainte de
 * aplicarea migrației). Folosit de Admin și de job. Nu trimite bun venit retroactiv.
 */
export async function reconcileDomainRequests({ db = defaultPrisma, now = new Date(), deps = {} } = {}) {
  return withPlanServiceTables(db, async () => {
    const rows = await db.vendorSubscription.findMany({
      where: { stripeSubscriptionId: { not: null }, status: { in: PAID_LIVE_STATUSES } },
      include: { plan: true },
      take: 1000,
    });
    let created = 0;
    for (const row of rows.filter(isEligiblePaidRow)) {
      const result = await ensureFirstDomainRequest({ db, row, now });
      if (result.created) {
        created += 1;
        await dispatchPlanServiceEvent({ db, kind: "admin_domain_request", refId: result.request.id, vendorId: row.vendorId, now, deps });
      }
    }
    return { checked: rows.length, created };
  });
}

/* ---------- Admin ---------- */

const AdminStatuses = ["OPEN", "IN_PROGRESS", "COMPLETED", "CANCELLED"];

/**
 * Admin actualizează solicitarea: status, magazin, domeniul preferat / configurat.
 * Nu cumpără domeniul: „COMPLETED” doar consemnează că a fost înregistrat și configurat manual.
 */
export async function updateDomainRequest({ db = defaultPrisma, id, input, now = new Date() }) {
  return withPlanServiceTables(db, async () => {
    const request = await db.vendorDomainRequest.findUnique({ where: { id } });
    if (!request) throw new PlanServiceError(404, "domain_request_not_found", "Solicitarea nu există.");

    const data = {};
    if (input.status !== undefined) {
      if (!AdminStatuses.includes(input.status)) throw new PlanServiceError(400, "invalid_status", "Status invalid.");
      data.status = input.status;
      data.completedAt = input.status === "COMPLETED" ? request.completedAt ?? now : null;
      data.cancelledAt = input.status === "CANCELLED" ? request.cancelledAt ?? now : null;
    }
    for (const field of ["preferredDomain", "configuredDomain"]) {
      if (input[field] === undefined) continue;
      const domain = normalizeDomain(input[field]);
      if (domain === undefined) throw new PlanServiceError(400, "invalid_domain", "Domeniul nu are un format valid.");
      data[field] = domain;
    }
    if (input.serviceId !== undefined) {
      if (input.serviceId === null) data.serviceId = null;
      else {
        const store = await db.vendorService.findFirst({ where: { id: input.serviceId, vendorId: request.vendorId }, select: { id: true } });
        if (!store) throw new PlanServiceError(400, "invalid_store", "Magazinul nu aparține acestui furnizor.");
        data.serviceId = store.id;
      }
    }
    try {
      return await db.vendorDomainRequest.update({ where: { id }, data });
    } catch (error) {
      if (isP2002(error)) throw new PlanServiceError(409, "store_has_domain", "Magazinul are deja o solicitare de domeniu.");
      throw error;
    }
  });
}

const CANCELLED = "CANCELLED";

async function activeVendorDomains(db, vendorId) {
  if (!db.vendorDomain?.findMany) return [];
  try {
    return await db.vendorDomain.findMany({
      where: { vendorId, techStatus: { not: "DISCONNECTED" } },
      select: { id: true, hostname: true, serviceId: true, domainRequestId: true },
    });
  } catch (error) {
    if (error?.code === "P2021" || error?.code === "P2022") return []; // migrația domeniilor neaplicată
    throw error;
  }
}

/**
 * Domeniile disponibile ale furnizorului (aceeași regulă pentru solicitarea automată și cea din Admin):
 * Pro 1, Business max. 3, câte unul pe magazin; ocupă un loc orice solicitare neanulată și orice domeniu
 * conectat / în lucru care nu aparține unei solicitări active.
 */
export async function domainAvailability(db, vendorId, { now = new Date(), planAt = null } = {}) {
  const resolver = planAt || (await loadEffectivePlanResolver([vendorId], { db, now }));
  const effective = resolver(vendorId);
  const rights = planRights(effective);
  const max = rights.isPaidPlan ? MAX_DOMAINS_BY_PLAN[effective.planCode] || 0 : 0;
  const [requests, domains, stores] = await Promise.all([
    db.vendorDomainRequest.findMany({
      where: { vendorId },
      orderBy: { slot: "asc" },
      select: { id: true, slot: true, status: true, serviceId: true, preferredDomain: true, configuredDomain: true },
    }),
    activeVendorDomains(db, vendorId),
    eligibleStores(db, vendorId),
  ]);
  const active = requests.filter((r) => r.status !== CANCELLED);
  const activeIds = new Set(active.map((r) => r.id));
  const extraDomains = domains.filter((d) => !d.domainRequestId || !activeIds.has(d.domainRequestId));
  const used = active.length + extraDomains.length;
  const takenBy = new Map();
  for (const r of active) if (r.serviceId) takenBy.set(r.serviceId, `solicitarea de domeniu ${r.slot}${r.configuredDomain || r.preferredDomain ? ` (${r.configuredDomain || r.preferredDomain})` : ""}`);
  for (const d of domains) if (d.serviceId) takenBy.set(d.serviceId, `domeniul ${d.hostname}`);
  return {
    eligible: max > 0,
    planCode: effective.planCode,
    planName: effective.planName || effective.planCode,
    isPaidPlan: rights.isPaidPlan,
    inGrace: Boolean(rights.inGrace),
    subscriptionId: effective.subscriptionId || null,
    stripeSubscriptionId: effective.subscription?.stripeSubscriptionId ?? null,
    max,
    used,
    available: Math.max(0, max - used),
    stores: stores.map((st) => ({ id: st.id, name: st.profile?.displayName || "Magazin", free: !takenBy.has(st.id), takenBy: takenBy.get(st.id) || null })),
    requests: active.map((r) => ({ id: r.id, slot: r.slot, status: r.status, domain: r.configuredDomain || r.preferredDomain || null, serviceId: r.serviceId })),
    allSlots: requests.map((r) => r.slot),
    cancelledHolding: requests.filter((r) => r.status === CANCELLED && r.serviceId).map((r) => ({ id: r.id, serviceId: r.serviceId })),
  };
}

/** Domeniul dorit: același format ca la achiziție (.ro, fără subdomenii, nerezervat). */
function requestedHostname(value) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const parsed = normalizeDomainHostname(value);
  if (!parsed.ok) throw new PlanServiceError(400, parsed.code || "invalid_domain", parsed.message || "Domeniul nu este valid.");
  return parsed.hostname;
}

/**
 * Admin inițiază manual o solicitare de domeniu (inclusiv al 2-lea / al 3-lea magazin Business).
 * Același flux ca solicitarea automată de după plată: aceeași tabelă, aceeași limită, aceleași etape
 * („Administrare domenii”). Verificări în backend, serializate pe furnizor (același lock ca achiziția):
 * plan eligibil, locuri libere, magazin al furnizorului și fără alt domeniu, domeniu nesolicitat / necumpărat.
 * Notițele interne merg în notițele Admin ale furnizorului (aceleași ca în „Abonamente furnizori”).
 */
export async function addDomainRequestByAdmin({
  db = defaultPrisma,
  vendorId,
  serviceId = null,
  preferredDomain = null,
  notes = null,
  adminUserId = null,
  requireStore = false,
  now = new Date(),
}) {
  return withPlanServiceTables(db, async () => {
    const hostname = requestedHostname(preferredDomain);
    const note = String(notes || "").trim().slice(0, 4000);

    const run = async (tx) => {
      if (typeof tx.$executeRaw === "function") await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`vendor-domains:${vendorId}`}))`;
      const vendor = await tx.vendor.findUnique({ where: { id: vendorId }, select: { id: true } });
      if (!vendor) throw new PlanServiceError(404, "vendor_not_found", "Furnizorul nu există.");

      const av = await domainAvailability(tx, vendorId, { now });
      if (!av.eligible) throw new PlanServiceError(409, "plan_not_eligible", "Furnizorul nu are un abonament Pro sau Business activ: nu poate primi un domeniu propriu.");
      if (av.available <= 0) {
        throw new PlanServiceError(
          409,
          "domain_limit_reached",
          `Planul ${av.planName} include maximum ${av.max} ${av.max === 1 ? "domeniu" : "domenii"}, iar furnizorul le folosește deja (${av.used}).`
        );
      }

      let storeId = serviceId || null;
      if (storeId) {
        const store = av.stores.find((st) => st.id === storeId);
        if (!store) throw new PlanServiceError(400, "invalid_store", "Magazinul nu aparține acestui furnizor (sau nu este un magazin de produse).");
        if (!store.free) throw new PlanServiceError(409, "store_has_domain", `Magazinul „${store.name}” are deja ${store.takenBy}. Un magazin poate avea un singur domeniu propriu.`);
      } else if (requireStore) {
        throw new PlanServiceError(400, "store_required", "Alege magazinul pentru care se solicită domeniul.");
      } else {
        storeId = av.stores.find((st) => st.free)?.id ?? null;
      }

      if (hostname) {
        const requested = await tx.vendorDomainRequest.findFirst({
          where: { status: { not: CANCELLED }, OR: [{ preferredDomain: hostname }, { configuredDomain: hostname }] },
          select: { vendorId: true },
        });
        if (requested) {
          throw new PlanServiceError(409, "domain_already_requested", requested.vendorId === vendorId ? "Furnizorul are deja o solicitare pentru acest domeniu." : "Domeniul este deja solicitat pentru alt furnizor.");
        }
        const bought = tx.vendorDomain?.findUnique ? await tx.vendorDomain.findUnique({ where: { hostname }, select: { id: true } }).catch(() => null) : null;
        if (bought) throw new PlanServiceError(409, "domain_taken", "Domeniul este deja înregistrat în Artfest.");
      }

      // o solicitare anulată nu mai ține magazinul ocupat (serviceId e unic pe solicitări)
      const holding = av.cancelledHolding.find((c) => c.serviceId === storeId);
      if (holding) await tx.vendorDomainRequest.update({ where: { id: holding.id }, data: { serviceId: null } });

      const used = new Set(av.allSlots);
      let slot = 1;
      while (used.has(slot)) slot += 1;

      const request = await tx.vendorDomainRequest.create({
        data: {
          vendorId,
          slot,
          serviceId: storeId,
          vendorSubscriptionId: av.subscriptionId,
          stripeSubscriptionId: av.stripeSubscriptionId,
          planCode: av.planCode,
          source: "admin",
          preferredDomain: hostname,
        },
      });
      if (note && tx.vendorAdminNote?.create) {
        await tx.vendorAdminNote.create({
          data: { vendorId, body: `Solicitare domeniu ${slot}${hostname ? ` (${hostname})` : ""}: ${note}`.slice(0, 5000), authorUserId: adminUserId ?? null },
        });
      }
      return request;
    };

    try {
      return typeof db.$transaction === "function" ? await db.$transaction(run, { timeout: 15000 }) : await run(db);
    } catch (error) {
      if (isP2002(error)) throw new PlanServiceError(409, "domain_request_conflict", "Solicitarea există deja sau magazinul are deja un domeniu.");
      throw error;
    }
  });
}

/**
 * „Am deja un domeniu”: furnizorul (Pro / Business) indică un domeniu pe care îl deține deja, pentru unul
 * dintre magazinele lui. Se creează DOAR o solicitare (source = vendor_existing); nimic nu se cumpără și
 * nimic nu se modifică în DNS. Adminul verifică titularul și data expirării, apoi conectează domeniul din
 * „Administrare domenii” (verificarea DNS existentă păstrează MX / TXT). Aceeași limită de locuri ca restul:
 * dacă furnizorul are încă solicitarea inclusă neconfigurată (fără domeniu ales), ea devine solicitarea
 * pentru domeniul existent (furnizorul alege propriul domeniu în locul celui inclus).
 */
export async function submitExistingDomain({ db = defaultPrisma, vendorId, serviceId, hostname: raw, now = new Date() }) {
  return withPlanServiceTables(db, async () => {
    const parsed = normalizeDomainHostname(raw, { anyTld: true });
    if (!parsed.ok) throw new PlanServiceError(400, parsed.code || "invalid_domain", parsed.message || "Domeniul nu este valid.");
    const hostname = parsed.hostname;
    if (!serviceId) throw new PlanServiceError(400, "store_required", "Alege magazinul pentru care conectezi domeniul.");

    const run = async (tx) => {
      if (typeof tx.$executeRaw === "function") await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`vendor-domains:${vendorId}`}))`;
      const av = await domainAvailability(tx, vendorId, { now });
      if (!av.eligible) throw new PlanServiceError(403, "plan_required", "Conectarea unui domeniu propriu este disponibilă pentru abonamentele Pro și Business.");

      const requested = await tx.vendorDomainRequest.findFirst({
        where: { status: { not: CANCELLED }, OR: [{ preferredDomain: hostname }, { configuredDomain: hostname }] },
        select: { vendorId: true },
      });
      if (requested) throw new PlanServiceError(409, "domain_already_requested", requested.vendorId === vendorId ? "Ai trimis deja o solicitare pentru acest domeniu." : "Domeniul este deja asociat altui cont. Contactează echipa Artfest.");
      const known = tx.vendorDomain?.findUnique ? await tx.vendorDomain.findUnique({ where: { hostname }, select: { id: true } }).catch(() => null) : null;
      if (known) throw new PlanServiceError(409, "domain_taken", "Domeniul este deja înregistrat în Artfest. Contactează echipa Artfest.");

      // solicitarea inclusă încă neconfigurată (deschisă, fără domeniu ales și fără domeniu creat) se refolosește
      const reusable = av.requests.find((r) => r.status === "OPEN" && !r.domain && (!r.serviceId || r.serviceId === serviceId));
      const store = av.stores.find((st) => st.id === serviceId);
      if (!store) throw new PlanServiceError(400, "invalid_store", "Magazinul nu îți aparține.");
      const storeTakenByOther = !store.free && !(reusable && reusable.serviceId === serviceId);
      if (storeTakenByOther) throw new PlanServiceError(409, "store_has_domain", `Magazinul „${store.name}” are deja ${store.takenBy}.`);

      const holding = av.cancelledHolding.find((c) => c.serviceId === serviceId);
      if (holding) await tx.vendorDomainRequest.update({ where: { id: holding.id }, data: { serviceId: null } });

      if (reusable) {
        return tx.vendorDomainRequest.update({
          where: { id: reusable.id },
          data: { source: EXISTING_DOMAIN_SOURCE, preferredDomain: hostname, serviceId },
        });
      }
      if (av.available <= 0) {
        throw new PlanServiceError(409, "domain_limit_reached", `Planul ${av.planName} include maximum ${av.max} ${av.max === 1 ? "domeniu" : "domenii"} (câte unul pe magazin).`);
      }
      const used = new Set(av.allSlots);
      let slot = 1;
      while (used.has(slot)) slot += 1;
      return tx.vendorDomainRequest.create({
        data: {
          vendorId,
          slot,
          serviceId,
          vendorSubscriptionId: av.subscriptionId,
          stripeSubscriptionId: av.stripeSubscriptionId,
          planCode: av.planCode,
          source: EXISTING_DOMAIN_SOURCE,
          preferredDomain: hostname,
        },
      });
    };
    try {
      return typeof db.$transaction === "function" ? await db.$transaction(run, { timeout: 15000 }) : await run(db);
    } catch (error) {
      if (isP2002(error)) throw new PlanServiceError(409, "domain_request_conflict", "Magazinul are deja o solicitare de domeniu.");
      throw error;
    }
  });
}

/** Căutarea furnizorului pentru „Adaugă domeniu”: nume, email; cu abonamentul și locurile disponibile. */
export async function searchVendorsForDomainRequest({ db = defaultPrisma, q = "", now = new Date(), take = 15 }) {
  return withPlanServiceTables(db, async () => {
    const term = String(q || "").trim().slice(0, 100);
    if (term.length < 2) return { items: [] };
    const vendors = await db.vendor.findMany({
      where: {
        OR: [
          { displayName: { contains: term, mode: "insensitive" } },
          { email: { contains: term, mode: "insensitive" } },
          { user: { is: { email: { contains: term, mode: "insensitive" } } } },
        ],
      },
      orderBy: { displayName: "asc" },
      take,
      select: { id: true, displayName: true, isActive: true, email: true, user: { select: { email: true } } },
    });
    if (!vendors.length) return { items: [] };
    const planAt = await loadEffectivePlanResolver(vendors.map((v) => v.id), { db, now });
    const items = [];
    for (const v of vendors) {
      const av = await domainAvailability(db, v.id, { now, planAt });
      items.push({
        id: v.id,
        name: v.displayName,
        email: v.user?.email || v.email || null,
        isActive: v.isActive,
        plan: { code: av.planCode, name: av.planName, isPaid: av.isPaidPlan, inGrace: av.inGrace },
        max: av.max,
        used: av.used,
        available: av.available,
        eligible: av.eligible,
        stores: av.stores,
        requests: av.requests,
      });
    }
    return { items };
  });
}

export { eligibleStores };
