// backend/src/services/domains/domainService.js
//
// Administrare domenii (Admin). Reutilizează: VendorDomainRequest (solicitarea creată după plată),
// VendorMeeting (discuțiile), planul efectiv (effectivePlan.js), Store Builder (IndependentStore +
// resolvePublicStore) și PlanServiceDispatch (notificări fără duplicate).
//
// Garanții:
//  - un domeniu (apex) există o singură dată în Artfest (unic în DB) și nu poate fi rezervat infrastructurii;
//  - un magazin are cel mult un domeniu nedeconectat (index parțial în DB + verificare aici);
//  - eligibilitatea (Pro 1 / Business 3, plan plătit activ) se verifică în backend, sub lock pe furnizor;
//  - operațiunile tehnice sunt serializate per domeniu (lock cu expirare) și idempotente la furnizor;
//  - costurile și documentele doar se ADAUGĂ (corecțiile sunt rânduri noi); documentele sunt private;
//  - fiecare acțiune Admin lasă un eveniment de audit (fără secrete).
// Nu cumpără, nu reînnoiește și nu plătește nimic. Nu atinge DNS-ul artfest.ro.

import crypto from "node:crypto";
import { prisma as defaultPrisma } from "../../db.js";
import { domainsInfraConfig, publicInfraView, simulationAllowed } from "../../config/domainsInfra.js";
import { ownStorePublishRight } from "../storeBuilder/publishRight.js";
import { loadEffectivePlanResolver, planRights } from "../effectivePlan.js";
import { resolvePublicStore } from "../storeBuilder/independentStoreService.js";
import { dispatchPlanServiceEvent } from "../planServices/planServiceNotifications.js";
import {
  DAY_MS,
  DomainError,
  MAX_DOMAINS_BY_PLAN,
  includedPurchaseDecision,
  isIncludedDomain,
  STAGE_LABELS,
  STAGES,
  TECH_STATUS_LABELS,
  domainStage,
  errorMessage,
  expiryMilestone,
  formatCents,
  hostnameFromRequestHost,
  normalizeDomainHostname,
  parseAmountToCents,
  publicationChecks,
  renewalEligibility,
  toCsv,
} from "./domainRules.js";
import { evaluateConnection } from "./domainConnection.js";
import { ProviderError } from "./providers/providerError.js";
import { createSimulatedProvider } from "./providers/simulatedProvider.js";
import { createVercelProvider } from "./providers/vercelProvider.js";
import { createDnsProbe } from "./providers/dnsProbe.js";
import { DNS_STATUS_LABELS, allowsNameserverChange, assessDns, dnsInventory, isAssessment } from "./dnsAssessment.js";

export { DomainError };

const LOCK_MS = 2 * 60 * 1000;
const STORE_TYPE_CODE = "products";
const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;

/* ---------- infrastructură comună ---------- */

const unavailable = () =>
  new DomainError(503, "domains_unavailable", "Administrarea domeniilor nu este disponibilă: migrația 20261212180000_vendor_domains nu este aplicată.");

export async function withDomainTables(db, run) {
  if (!db?.vendorDomain || !db?.vendorDomainRequest) throw unavailable();
  try {
    return await run();
  } catch (error) {
    if (error?.code === "P2021" || error?.code === "P2022") throw unavailable();
    throw error;
  }
}

const isP2002 = (e) => e?.code === "P2002";
const notFound = () => new DomainError(404, "domain_not_found", "Domeniul nu există.");

async function audit(db, domainId, action, { actorUserId = null, fromStatus = null, toStatus = null, message = null, details = null } = {}) {
  await db.vendorDomainEvent.create({
    data: { domainId, action, actorUserId, fromStatus, toStatus, message: message ? String(message).slice(0, 500) : null, details },
  });
}

/** Adaptorul pentru un domeniu: real doar pentru domeniile create în modul real și cu infrastructura activă. */
function infraFor(domain, { env = process.env, deps = {} } = {}) {
  if (deps.infra) return deps.infra(domain);
  const cfg = domainsInfraConfig(env);
  if (domain.provider === "vercel") {
    if (!cfg.live) {
      throw new DomainError(409, "infra_not_configured", "Domeniul este conectat la Vercel, dar integrarea reală nu este configurată pe acest server. Nu s-a făcut nicio operațiune.");
    }
    return {
      provider: createVercelProvider({ token: env.VERCEL_API_TOKEN, projectId: cfg.vercel.projectId, teamId: cfg.vercel.teamId }),
      probe: createDnsProbe(),
      simState: () => null,
      markNameserversSet: () => {},
    };
  }
  if (!cfg.simulationAllowed) {
    throw new DomainError(409, "simulation_not_allowed", "Domeniul a fost creat în modul simulare și nu poate fi folosit pe serverul de producție. Nu s-a făcut nicio operațiune.");
  }
  const sim = createSimulatedProvider(domain.providerState?.sim || {});
  return { provider: sim.provider, probe: sim.probe, simState: sim.state, markNameserversSet: sim.markNameserversSet };
}

/* ---------- eligibilitate ---------- */

async function vendorPlan(db, vendorId, now) {
  const planAt = await loadEffectivePlanResolver([vendorId], { db, now });
  const effective = planAt(vendorId);
  return { effective, rights: planRights(effective) };
}

/** Plan plătit activ + limita de domenii nedeconectate (Pro 1, Business 3). */
async function assertPlanAllows(db, vendorId, { exceptDomainId = null, now }) {
  const { effective, rights } = await vendorPlan(db, vendorId, now);
  const max = MAX_DOMAINS_BY_PLAN[effective.planCode] || 0;
  if (!rights.isPaidPlan || !max) {
    throw new DomainError(409, "plan_not_eligible", "Furnizorul nu are un abonament Pro sau Business activ: domeniul nu poate fi asociat sau conectat.");
  }
  const active = await db.vendorDomain.count({
    where: { vendorId, techStatus: { not: "DISCONNECTED" }, ...(exceptDomainId ? { id: { not: exceptDomainId } } : {}) },
  });
  if (active >= max) {
    throw new DomainError(409, "domain_limit_reached", `Planul ${effective.planName || effective.planCode} include maximum ${max} ${max === 1 ? "domeniu" : "domenii"} (câte unul pe magazin).`);
  }
  return effective;
}

/** Achizițiile incluse din istoric (cost suportat de Artfest), inclusiv domeniile deconectate. */
export async function countIncludedPurchases(db, vendorId) {
  return db.vendorDomain.count({
    // costul CURENT al achiziției (o corectură înlocuiește costul inițial)
    where: { vendorId, costs: { some: { kind: "PURCHASE", artfestCostCents: { gt: 0 }, correction: { is: null } } } },
  });
}

/** Regula domeniilor incluse (domainRules.includedPurchaseDecision); verificată sub lock-ul furnizorului. */
async function assertIncludedRight(db, vendorId, effective, artfestCostCents) {
  const max = MAX_DOMAINS_BY_PLAN[effective.planCode] || 0;
  const decision = includedPurchaseDecision({ max, includedPurchases: await countIncludedPurchases(db, vendorId), artfestCostCents });
  if (!decision.allowed) throw new DomainError(409, decision.code, decision.message);
  return decision;
}

async function assertStoreFree(db, { vendorId, serviceId, exceptDomainId = null }) {
  const store = await db.vendorService.findFirst({
    where: { id: serviceId, vendorId, type: { is: { code: STORE_TYPE_CODE } } },
    select: { id: true },
  });
  if (!store) throw new DomainError(400, "invalid_store", "Magazinul nu aparține acestui furnizor (sau nu este un magazin de produse).");
  const taken = await db.vendorDomain.findFirst({
    where: { serviceId, techStatus: { not: "DISCONNECTED" }, ...(exceptDomainId ? { id: { not: exceptDomainId } } : {}) },
    select: { hostname: true },
  });
  if (taken) throw new DomainError(409, "store_has_domain", `Magazinul are deja domeniul ${taken.hostname}. Un magazin poate avea un singur domeniu propriu (www nu e domeniu separat).`);
}

const lockVendor = (tx, vendorId) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`vendor-domains:${vendorId}`}))`;

/* ---------- context pentru listă și fișă ---------- */

const SERVICE_SELECT = {
  id: true,
  vendorId: true,
  isActive: true,
  status: true,
  vendor: { select: { isActive: true, displayName: true } },
  profile: { select: { displayName: true, slug: true } },
  independentStore: { select: { status: true, publishedVersionId: true, publishedVersion: { select: { number: true, createdAt: true } } } },
};

const isServiceLive = (s) => Boolean(s?.isActive && s.status === "ACTIVE" && s.vendor?.isActive);

function storeView(service) {
  if (!service) return null;
  const site = service.independentStore;
  return {
    serviceId: service.id,
    vendorId: service.vendorId,
    name: service.profile?.displayName || service.vendor?.displayName || "Magazin",
    slug: service.profile?.slug || null,
    live: isServiceLive(service),
    builder: site ? { status: site.status, publishedVersion: site.publishedVersion?.number ?? null } : null,
    published: Boolean(site && site.status === "PUBLISHED" && site.publishedVersionId),
  };
}

function accessFrom(rights, env) {
  const publish = ownStorePublishRight(rights, env);
  return { isPaidPlan: rights.isPaidPlan, inGrace: rights.inGrace, canPublish: publish.canPublish, publishTestMode: publish.source === "local_test" };
}

function planSummary(effective) {
  return {
    code: effective.planCode,
    name: effective.planName || effective.plan?.name || effective.planCode,
    isPaid: effective.planCode !== "basic" && Boolean(effective.subscription),
    inGrace: Boolean(effective.inGrace),
    subscriptionId: effective.subscriptionId || null,
    status: effective.subscription?.status || null,
    period: effective.subscription?.meta?.period || null,
    endAt: effective.subscription?.endAt || null,
  };
}

/* ---------- listă + indicatori ---------- */

const DOMAIN_INCLUDE = {
  vendor: { select: { id: true, displayName: true } },
  service: { select: SERVICE_SELECT },
  domainRequest: { select: { id: true, slot: true, planCode: true, status: true, preferredDomain: true, configuredDomain: true, confirmedAt: true } },
  costs: { where: { correction: { is: null } }, select: { docsStatus: true } },
};

/**
 * Toate solicitările (fără domeniu încă) + toate domeniile, cu etapa calculată.
 * query: { q, stage, group, vendorId, page, pageSize }
 */
export async function listDomains({ db = defaultPrisma, query = {}, env = process.env, now = new Date() } = {}) {
  return withDomainTables(db, async () => {
    const [requests, domains] = await Promise.all([
      db.vendorDomainRequest.findMany({
        where: { domain: { is: null }, status: { not: "CANCELLED" } },
        include: {
          vendor: { select: { id: true, displayName: true } },
          service: { select: { id: true, profile: { select: { displayName: true } } } },
          meetings: { where: { status: "SCHEDULED" }, select: { id: true, startsAt: true }, orderBy: { startsAt: "asc" }, take: 1 },
        },
        orderBy: { createdAt: "asc" },
        take: 5000,
      }),
      db.vendorDomain.findMany({ include: DOMAIN_INCLUDE, orderBy: { createdAt: "desc" }, take: 5000 }),
    ]);

    const vendorIds = [...new Set([...requests.map((r) => r.vendorId), ...domains.map((d) => d.vendorId)])];
    const planAt = vendorIds.length ? await loadEffectivePlanResolver(vendorIds, { db, now }) : () => null;

    const items = [
      ...requests.map((r) => {
        const stage = domainStage({ request: r, now });
        return {
          kind: "request",
          id: r.id,
          requestId: r.id,
          vendorId: r.vendorId,
          vendorName: r.vendor?.displayName || "Furnizor",
          storeName: r.service?.profile?.displayName || null,
          hostname: r.configuredDomain || r.preferredDomain || null,
          stage,
          planCode: r.planCode,
          needsContact: r.status === "OPEN" && !r.meetings.length,
          nextMeetingAt: r.meetings[0]?.startsAt || null,
          createdAt: r.createdAt,
        };
      }),
      ...domains.map((d) => {
        const effective = planAt(d.vendorId);
        const rights = effective ? planRights(effective) : { isPaidPlan: false, inGrace: false, canPublishOwnStore: false };
        const publication = publicationChecks({ domain: d, store: storeView(d.service), access: accessFrom(rights, env), now, realOnly: !simulationAllowed(env) });
        const stage = domainStage({ request: d.domainRequest, domain: d, publication, now });
        const daysLeft = Math.ceil((new Date(d.expiresAt).getTime() - now.getTime()) / DAY_MS);
        return {
          kind: "domain",
          id: d.id,
          requestId: d.domainRequestId,
          vendorId: d.vendorId,
          vendorName: d.vendor?.displayName || "Furnizor",
          storeName: d.service?.profile?.displayName || null,
          hostname: d.hostname,
          stage,
          techStatus: d.techStatus,
          planCode: effective?.planCode || null,
          expiresAt: d.expiresAt,
          daysLeft,
          missingDocs: d.costs.some((c) => c.docsStatus === "MISSING" || c.docsStatus === "REJECTED"),
          lastError: d.techStatus === "ERROR" ? d.lastError : null,
          createdAt: d.createdAt,
        };
      }),
    ];

    const counts = Object.fromEntries(STAGES.map(([key]) => [key, 0]));
    for (const it of items) counts[it.stage] = (counts[it.stage] || 0) + 1;
    const live = items.filter((i) => i.kind === "domain" && i.stage !== "DISCONNECTED");
    const indicators = {
      requests: items.filter((i) => i.kind === "request").length,
      toContact: items.filter((i) => i.needsContact).length,
      inSetup: live.filter((i) => ["PURCHASED", "CONNECTING", "NEEDS_VERIFICATION", "AWAITING_NAMESERVERS", "AWAITING_DNS", "AWAITING_SSL"].includes(i.stage)).length,
      active: counts.ACTIVE,
      problems: counts.ERROR + counts.NEEDS_VERIFICATION,
      expiringSoon: live.filter((i) => i.daysLeft > 0 && i.daysLeft <= 30).length,
      expired: counts.EXPIRED,
      missingDocs: live.filter((i) => i.missingDocs).length,
    };

    const q = String(query.q || "").trim().toLowerCase();
    const filtered = items.filter((it) => {
      if (query.vendorId && it.vendorId !== query.vendorId) return false;
      if (query.stage && it.stage !== query.stage) return false;
      if (query.group === "to_contact" && !it.needsContact) return false;
      if (query.group === "expiring" && !(it.kind === "domain" && it.stage !== "DISCONNECTED" && it.daysLeft <= 30)) return false;
      if (query.group === "problems" && !["ERROR", "NEEDS_VERIFICATION"].includes(it.stage)) return false;
      if (query.group === "missing_docs" && !it.missingDocs) return false;
      if (q && ![it.hostname, it.vendorName, it.storeName].some((v) => String(v || "").toLowerCase().includes(q))) return false;
      return true;
    });
    // renewal: eligibilitatea cere istoricul abonamentelor, calculată doar pentru pagina cerută (vezi fișa)

    const pageSize = Math.min(Math.max(Number(query.pageSize) || 25, 5), 100);
    const page = Math.max(Number(query.page) || 1, 1);
    const start = (page - 1) * pageSize;
    return {
      items: filtered.slice(start, start + pageSize),
      total: filtered.length,
      page,
      pageSize,
      counts,
      indicators,
      stages: STAGES.map(([key, label]) => ({ key, label })),
      infra: publicInfraView(env),
    };
  });
}

/* ---------- fișa ---------- */

async function subscriptionsOf(db, vendorId) {
  return db.vendorSubscription.findMany({
    where: { vendorId },
    include: { plan: { select: { code: true, interval: true, name: true } } },
    orderBy: { startAt: "asc" },
  });
}

function costView(c) {
  return {
    id: c.id,
    kind: c.kind,
    amountCents: c.amountCents,
    currency: c.currency,
    artfestCostCents: c.artfestCostCents,
    paidAt: c.paidAt,
    serviceProvider: c.serviceProvider,
    invoiceNumber: c.invoiceNumber,
    invoiceDate: c.invoiceDate,
    invoiceBeneficiary: c.invoiceBeneficiary,
    paymentMethod: c.paymentMethod,
    docsStatus: c.docsStatus,
    docsVerifiedAt: c.docsVerifiedAt,
    periodFrom: c.periodFrom,
    expiresAtAfter: c.expiresAtAfter,
    planCode: c.planCode,
    notes: c.notes,
    supersedesId: c.supersedesId,
    superseded: Boolean(c.correction),
    createdAt: c.createdAt,
    documents: (c.documents || []).map((d) => ({ id: d.id, kind: d.kind, fileName: d.fileName, mimeType: d.mimeType, sizeBytes: d.sizeBytes, createdAt: d.createdAt })),
  };
}

/** Instrucțiunile pentru RoTLD / DNS, din starea furnizorului (fără secrete). */
function instructionsFor(domain) {
  const state = domain.providerState || {};
  const nameservers = state.expectedNameservers || domainsInfraConfig().nameservers;
  const records = state.recommendedRecords || [];
  const assessment = isAssessment(domain.existingRecords) ? domain.existingRecords : null;
  const inventory = dnsInventory(assessment, records);
  return {
    dnsMode: domain.dnsMode,
    nameservers: [...nameservers],
    observedNameservers: state.observedNameservers || [],
    verification: state.verification || [],
    records,
    // verificarea serviciilor DNS existente (null = încă neverificat; se face la „Conectează domeniul”)
    dnsCheck: assessment
      ? {
          status: assessment.status,
          label: DNS_STATUS_LABELS[assessment.status],
          reasons: assessment.reasons,
          checkedAt: assessment.checkedAt,
          currentNameservers: assessment.nameservers,
          nameserversAllowed: allowsNameserverChange(assessment),
        }
      : null,
    preserve: inventory.preserve,
    conflicts: inventory.conflicts,
    steps:
      domain.dnsMode === "vercel_nameservers"
        ? [
            "Intră în contul RoTLD în care a fost înregistrat domeniul (contul furnizorului sau cel folosit la achiziție). Parola contului nu se cere și nu se salvează în Artfest.",
            "Deschide administrarea domeniului și alege modificarea serverelor DNS (nameservere).",
            "Înlocuiește nameserverele existente cu cele afișate mai sus, exact în această formă, și salvează.",
            "Revino aici și apasă „Am configurat nameserverele”. Propagarea poate dura de la câteva minute la 24–48 de ore; folosește „Verifică din nou”.",
          ]
        : [
            "La furnizorul DNS actual al domeniului (cel indicat de nameserverele de mai sus), adaugă sau modifică DOAR înregistrarea A pentru @ și CNAME pentru www afișate mai sus. Nameserverele de la RoTLD nu se schimbă.",
            "Nu șterge și nu modifica înregistrările MX, TXT sau alte înregistrări: aparțin altor servicii (email, verificări). Artfest nu modifică nimic în DNS.",
            ...(inventory.conflicts.length ? ["Domeniul are deja un site: înlocuirea înregistrărilor A / CNAME pentru @ și www oprește site-ul vechi. Fă-o doar cu acordul furnizorului."] : []),
            "Dacă apare o înregistrare TXT de verificare, adaug-o pe lângă cele existente (nu o înlocui pe cele vechi).",
            "Revino aici și apasă „Verifică din nou”. Propagarea poate dura de la câteva minute la 24–48 de ore.",
          ],
  };
}

export async function getDomainDetail({ db = defaultPrisma, id, env = process.env, now = new Date() }) {
  return withDomainTables(db, async () => {
    const domain = await db.vendorDomain.findUnique({
      where: { id },
      include: {
        vendor: { select: { id: true, displayName: true, userId: true } },
        service: { select: SERVICE_SELECT },
        domainRequest: true,
        costs: { include: { correction: { select: { id: true } }, documents: { select: { id: true, kind: true, fileName: true, mimeType: true, sizeBytes: true, createdAt: true } } }, orderBy: { createdAt: "asc" } },
        events: { orderBy: { createdAt: "desc" }, take: 100 },
      },
    });
    if (!domain) throw notFound();

    const [{ effective, rights }, subs, meetings, vendorStores] = await Promise.all([
      vendorPlan(db, domain.vendorId, now),
      subscriptionsOf(db, domain.vendorId),
      db.vendorMeeting.findMany({
        where: { vendorId: domain.vendorId, ...(domain.domainRequestId ? { OR: [{ domainRequestId: domain.domainRequestId }, { domainRequestId: null }] } : {}) },
        select: { id: true, status: true, startsAt: true, preferredDomain: true },
        orderBy: { startsAt: "desc" },
        take: 20,
      }),
      db.vendorService.findMany({
        where: { vendorId: domain.vendorId, type: { is: { code: STORE_TYPE_CODE } } },
        select: { id: true, profile: { select: { displayName: true } } },
      }),
    ]);

    const store = storeView(domain.service);
    const publication = publicationChecks({ domain, store, access: accessFrom(rights, env), now, realOnly: !simulationAllowed(env) });
    const stage = domainStage({ request: domain.domainRequest, domain, publication, now });
    // domeniul deținut de furnizor nu e inclus în abonament: reînnoirea rămâne a furnizorului
    const purchase = domain.costs.find((c) => c.kind === "PURCHASE" && !c.correction);
    const included = isIncludedDomain({ domainRequestId: domain.domainRequestId, requestSource: domain.domainRequest?.source, purchaseArtfestCostCents: purchase?.artfestCostCents });
    const renewal = renewalEligibility({ subscriptions: subs, dueAt: domain.expiresAt, included, now });
    const lastCost = [...domain.costs].reverse().find((c) => !c.correction);

    return {
      domain: {
        id: domain.id,
        hostname: domain.hostname,
        wwwHostname: domain.wwwEnabled ? `www.${domain.hostname}` : null,
        wwwEnabled: domain.wwwEnabled,
        stage,
        stageLabel: STAGE_LABELS[stage],
        techStatus: domain.techStatus,
        techStatusLabel: TECH_STATUS_LABELS[domain.techStatus],
        registrar: domain.registrar,
        registrant: { type: domain.registrantType, name: domain.registrantName, taxId: domain.registrantTaxId, verified: domain.registrantVerified },
        purchasedAt: domain.purchasedAt,
        expiresAt: domain.expiresAt,
        notes: domain.notes,
        provider: domain.provider,
        providerProjectRef: domain.providerProjectRef,
        dnsMode: domain.dnsMode,
        sslStatus: domain.sslStatus,
        wwwStatus: domain.wwwStatus,
        httpsStatus: domain.httpsStatus,
        siteStatus: domain.siteStatus,
        verified: domain.providerState?.verified ?? null,
        nameserversConfirmedAt: domain.nameserversConfirmedAt,
        existingRecords: domain.existingRecords,
        existingRecordsAckAt: domain.existingRecordsAckAt,
        lastCheckedAt: domain.lastCheckedAt,
        lastErrorCode: domain.lastErrorCode,
        lastError: domain.lastError,
        operationInProgress: Boolean(domain.operationLockId && domain.operationLockedAt && now - domain.operationLockedAt < LOCK_MS),
        connectedAt: domain.connectedAt,
        publicationApprovedAt: domain.publicationApprovedAt,
        disconnectedAt: domain.disconnectedAt,
        disconnectReason: domain.disconnectReason,
        // scenariul se poate alege doar pentru domenii simulate ȘI doar într-un mediu unde simularea e permisă
        simulation: domain.provider === "simulated" && simulationAllowed(env) ? { scenario: domain.providerState?.sim?.scenario || "success" } : null,
        simulated: domain.provider === "simulated",
        createdAt: domain.createdAt,
      },
      vendor: { id: domain.vendor.id, name: domain.vendor.displayName },
      store,
      stores: vendorStores.map((s) => ({ id: s.id, name: s.profile?.displayName || "Magazin" })),
      plan: planSummary(effective),
      request: domain.domainRequest,
      meetings,
      publication,
      renewal: {
        ...renewal,
        dueAt: domain.expiresAt,
        estimatedCostCents: lastCost?.amountCents ?? null,
        currency: lastCost?.currency ?? null,
        renewals: domain.costs.filter((c) => c.kind === "RENEWAL" && !c.correction).length,
      },
      instructions: instructionsFor(domain),
      costs: domain.costs.map(costView),
      events: domain.events,
      infra: publicInfraView(env),
    };
  });
}

/**
 * Domeniile furnizorului, cum le vede EL (doar citire): conectarea, SSL, expirarea, eroarea pe înțeles și
 * pașii DNS de făcut la furnizorul lui DNS. Fără date interne (costuri, documente, note, titular, evenimente,
 * mesajele brute ale furnizorului de găzduire). Nimic nu se modifică aici.
 */
export async function vendorDomainsView({ db = defaultPrisma, vendorId, env = process.env, now = new Date() }) {
  if (!db?.vendorDomain?.findMany) return [];
  return withDomainTables(db, async () => {
    const rows = await db.vendorDomain.findMany({
      where: { vendorId: String(vendorId), techStatus: { not: "DISCONNECTED" } },
      include: { service: { select: SERVICE_SELECT }, domainRequest: true },
      orderBy: { createdAt: "asc" },
      take: 10,
    });
    if (!rows.length) return [];
    const { rights } = await vendorPlan(db, vendorId, now);
    const access = accessFrom(rights, env);
    return Promise.all(
      rows.map(async (domain) => {
        const store = storeView(domain.service);
        const publication = publicationChecks({ domain, store, access, now, realOnly: !simulationAllowed(env) });
        const stage = domainStage({ request: domain.domainRequest, domain, publication, now });
        const served = await resolveStoreByHost({ db, host: domain.hostname, env, now }).catch(() => ({ state: "unknown" }));
        const instructions = instructionsFor(domain);
        const daysLeft = domain.expiresAt ? Math.ceil((new Date(domain.expiresAt) - now) / DAY_MS) : null;
        return {
          id: domain.id,
          hostname: domain.hostname,
          wwwHostname: domain.wwwEnabled ? `www.${domain.hostname}` : null,
          store: store ? { id: store.serviceId, name: store.name } : null,
          stage,
          stageLabel: STAGE_LABELS[stage],
          connection: { status: domain.techStatus, label: TECH_STATUS_LABELS[domain.techStatus], ssl: domain.sslStatus, https: domain.httpsStatus, checkedAt: domain.lastCheckedAt },
          // public acum? live / suspendat (abonament sau limita planului) / încă nepublic
          state: served.state === "live" && served.store?.serviceId === domain.serviceId ? "live" : served.state === "suspended" ? "suspended" : "not_live",
          suspendedReason: served.state === "suspended" ? (served.reason === "plan_store_limit" ? "plan_store_limit" : "plan") : null,
          error: domain.lastErrorCode ? errorMessage(domain.lastErrorCode) : null,
          pending: publication.checks.filter((c) => !c.ok && c.key !== "approval").map((c) => c.label),
          expiresAt: domain.expiresAt,
          expiresInDays: daysLeft,
          simulated: domain.provider !== "vercel",
          ownedByVendor: domain.domainRequest?.source === EXISTING_DOMAIN_SOURCE,
          // alegerea „păstrează acest magazin activ” (downgrade): doar domenii conectate + aprobate
          canKeepActive: domain.techStatus === "CONNECTED" && Boolean(domain.publicationApprovedAt) && Boolean(domain.serviceId),
          dns:
            domain.techStatus === "CONNECTED"
              ? null
              : { mode: instructions.dnsMode, nameservers: instructions.nameservers, records: instructions.records, verification: instructions.verification, preserve: instructions.preserve, steps: instructions.steps },
        };
      })
    );
  });
}

/** Fișa unei solicitări fără domeniu încă (pentru „Confirmă domeniul” / „Confirmă achiziționarea”). */
export async function getRequestDetail({ db = defaultPrisma, id, now = new Date() }) {
  return withDomainTables(db, async () => {
    const request = await db.vendorDomainRequest.findUnique({
      where: { id },
      include: { vendor: { select: { id: true, displayName: true } }, domain: { select: { id: true, hostname: true } } },
    });
    if (!request) throw new DomainError(404, "domain_request_not_found", "Solicitarea nu există.");
    const [{ effective }, meetings, stores] = await Promise.all([
      vendorPlan(db, request.vendorId, now),
      db.vendorMeeting.findMany({
        where: { vendorId: request.vendorId },
        select: { id: true, status: true, startsAt: true, preferredDomain: true, domainRequestId: true },
        orderBy: { startsAt: "desc" },
        take: 20,
      }),
      db.vendorService.findMany({
        where: { vendorId: request.vendorId, type: { is: { code: STORE_TYPE_CODE } } },
        select: { id: true, profile: { select: { displayName: true } } },
      }),
    ]);
    return {
      request: { ...request, stage: domainStage({ request }), stageLabel: STAGE_LABELS[domainStage({ request })] },
      vendor: { id: request.vendor.id, name: request.vendor.displayName },
      plan: planSummary(effective),
      meetings,
      stores: stores.map((s) => ({ id: s.id, name: s.profile?.displayName || "Magazin" })),
    };
  });
}

/* ---------- înainte de achiziție ---------- */

/** „În discuție” / „Domeniu confirmat” pe solicitare (denumirea stabilită cu furnizorul). Nu rezervă nimic. */
export async function updateRequestStage({ db = defaultPrisma, id, input, now = new Date() }) {
  return withDomainTables(db, async () => {
    const request = await db.vendorDomainRequest.findUnique({ where: { id }, include: { domain: { select: { id: true } } } });
    if (!request) throw new DomainError(404, "domain_request_not_found", "Solicitarea nu există.");
    if (request.domain) throw new DomainError(409, "already_purchased", "Domeniul acestei solicitări a fost deja achiziționat.");
    const data = {};
    if (input.inDiscussion) data.status = "IN_PROGRESS";
    if (input.confirmedDomain !== undefined) {
      if (input.confirmedDomain === null) {
        data.configuredDomain = null;
        data.confirmedAt = null;
      } else {
        const parsed = normalizeDomainHostname(input.confirmedDomain);
        if (!parsed.ok) throw new DomainError(400, parsed.code, parsed.message);
        const taken = await db.vendorDomain.findUnique({ where: { hostname: parsed.hostname }, select: { id: true } });
        if (taken) throw new DomainError(409, "domain_taken", "Domeniul este deja înregistrat în Artfest pentru alt magazin.");
        data.configuredDomain = parsed.hostname;
        data.confirmedAt = now;
        data.status = "IN_PROGRESS";
      }
    }
    return { request: await db.vendorDomainRequest.update({ where: { id }, data }) };
  });
}

/* ---------- confirmarea achiziționării ---------- */

function parseDate(value, field, { required = false } = {}) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new DomainError(400, "invalid_input", `Completează ${field}.`);
    return null;
  }
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new DomainError(400, "invalid_input", `Data pentru ${field} nu este validă.`);
  return d;
}

function costData(input, { kind, now }) {
  const amountCents = parseAmountToCents(input.amount);
  if (amountCents === null) throw new DomainError(400, "invalid_amount", "Costul nu este valid (de exemplu 72,50).");
  const artfestCostCents = input.artfestCost === undefined || input.artfestCost === null || input.artfestCost === "" ? amountCents : parseAmountToCents(input.artfestCost);
  if (artfestCostCents === null || artfestCostCents > amountCents) {
    throw new DomainError(400, "invalid_amount", "Costul suportat de Artfest trebuie să fie între 0 și costul total.");
  }
  const currency = String(input.currency || "RON").toUpperCase();
  if (!["RON", "EUR"].includes(currency)) throw new DomainError(400, "invalid_currency", "Moneda trebuie să fie RON sau EUR.");
  const paymentMethod = input.paymentMethod || null;
  if (paymentMethod && !["company_card", "bank_transfer", "other"].includes(paymentMethod)) {
    throw new DomainError(400, "invalid_payment_method", "Modalitatea de plată nu este validă.");
  }
  const paidAt = parseDate(input.paidAt, "data plății");
  if (paidAt && paidAt > new Date(now.getTime() + DAY_MS)) throw new DomainError(400, "invalid_input", "Data plății nu poate fi în viitor.");
  return {
    kind,
    amountCents,
    currency,
    artfestCostCents,
    paidAt,
    serviceProvider: String(input.serviceProvider || "RoTLD").slice(0, 64),
    invoiceNumber: input.invoiceNumber ? String(input.invoiceNumber).trim().slice(0, 64) : null,
    invoiceDate: parseDate(input.invoiceDate, "data facturii"),
    invoiceBeneficiary: input.invoiceBeneficiary ? String(input.invoiceBeneficiary).trim().slice(0, 200) : null,
    paymentMethod,
    notes: input.notes ? String(input.notes).slice(0, 5000) : null,
    idempotencyKey: String(input.idempotencyKey || crypto.randomUUID()).slice(0, 64),
  };
}

/**
 * „Confirmă achiziționarea”: domeniul cumpărat MANUAL la RoTLD intră în Artfest, cu costul și (opțional)
 * solicitarea și magazinul. Rezultat: „Achiziționat – pregătit pentru conectare”.
 * Idempotent pe idempotencyKey (dublu click = același domeniu).
 */
export async function confirmPurchase({ db = defaultPrisma, input, adminUserId = null, env = process.env, now = new Date() }) {
  return withDomainTables(db, async () => {
    let vendorId = input.vendorId || null;
    let request = null;
    if (input.domainRequestId) {
      request = await db.vendorDomainRequest.findUnique({ where: { id: input.domainRequestId }, include: { domain: { select: { id: true, hostname: true } } } });
      if (!request) throw new DomainError(404, "domain_request_not_found", "Solicitarea nu există.");
      if (vendorId && vendorId !== request.vendorId) throw new DomainError(400, "vendor_mismatch", "Solicitarea aparține altui furnizor.");
      vendorId = request.vendorId;
    }
    // „Am deja un domeniu”: domeniul e al furnizorului (orice extensie), Artfest nu îl cumpără și nu îl plătește;
    // Adminul confirmă titularul și data expirării, iar DNS-ul existent (email etc.) se păstrează
    const ownedByVendor = request?.source === EXISTING_DOMAIN_SOURCE;
    const parsed = normalizeDomainHostname(input.hostname, { anyTld: ownedByVendor });
    if (!parsed.ok) throw new DomainError(400, parsed.code, parsed.message);
    const hostname = parsed.hostname;
    if (!vendorId) throw new DomainError(400, "vendor_required", "Alege furnizorul.");

    // dublu click / reîncercare: același domeniu, aceeași cheie -> rezultatul existent
    const existing = await db.vendorDomain.findUnique({ where: { hostname }, include: { costs: { select: { idempotencyKey: true } } } });
    if (existing) {
      if (input.idempotencyKey && existing.vendorId === vendorId && existing.costs.some((c) => c.idempotencyKey === input.idempotencyKey)) {
        return { domain: existing, duplicate: true };
      }
      throw new DomainError(409, "domain_taken", "Domeniul este deja înregistrat în Artfest. Un domeniu nu poate fi asociat cu doi furnizori sau două magazine.");
    }
    if (request?.domain) throw new DomainError(409, "request_has_domain", `Solicitarea are deja domeniul ${request.domain.hostname}.`);

    const registrantType = input.registrantType === "COMPANY" ? "COMPANY" : input.registrantType === "PERSON" ? "PERSON" : null;
    if (!registrantType) throw new DomainError(400, "invalid_registrant", "Alege tipul titularului (persoană fizică sau firmă).");
    const registrantName = String(input.registrantName || "").trim();
    if (registrantName.length < 2) throw new DomainError(400, "invalid_registrant", "Completează numele titularului dreptului de folosință.");
    const registrantTaxId = registrantType === "COMPANY" ? String(input.registrantTaxId || "").trim().toUpperCase().replace(/\s/g, "") || null : null;
    if (registrantTaxId && !/^(RO)?\d{2,10}$/.test(registrantTaxId)) throw new DomainError(400, "invalid_registrant", "CUI-ul titularului nu este valid.");

    const purchasedAt = parseDate(input.purchasedAt, "data achiziționării", { required: true });
    const expiresAt = parseDate(input.expiresAt, "data expirării", { required: true });
    if (expiresAt <= purchasedAt) throw new DomainError(400, "invalid_dates", "Data expirării trebuie să fie după data achiziționării.");
    if (purchasedAt > new Date(now.getTime() + DAY_MS)) throw new DomainError(400, "invalid_dates", "Data achiziționării nu poate fi în viitor.");
    const cost = costData(ownedByVendor ? { amount: "0", artfestCost: "0", currency: "RON" } : input.cost || {}, { kind: "PURCHASE", now });
    if (input.idempotencyKey) cost.idempotencyKey = String(input.idempotencyKey).slice(0, 64);

    const serviceId = input.serviceId || request?.serviceId || null;
    const cfg = domainsInfraConfig(env);

    try {
      const domain = await db.$transaction(async (tx) => {
        await lockVendor(tx, vendorId);
        const effective = await assertPlanAllows(tx, vendorId, { now });
        await assertIncludedRight(tx, vendorId, effective, cost.artfestCostCents);
        if (serviceId) await assertStoreFree(tx, { vendorId, serviceId });
        const created = await tx.vendorDomain.create({
          data: {
            vendorId,
            serviceId,
            domainRequestId: request?.id || null,
            hostname,
            wwwEnabled: input.wwwEnabled !== false,
            registrar: ownedByVendor ? String(input.registrar || "Deținut de furnizor").slice(0, 100) : "RoTLD",
            registrantType,
            registrantName: registrantName.slice(0, 200),
            registrantTaxId,
            registrantVerified: input.registrantVerified === true,
            purchasedAt,
            expiresAt,
            notes: input.notes ? String(input.notes).slice(0, 5000) : null,
            // domeniu existent: implicit înregistrări la furnizorul DNS actual (nameserverele nu se schimbă)
            dnsMode: input.dnsMode === "external_records" || (ownedByVendor && input.dnsMode !== "vercel_nameservers") ? "external_records" : "vercel_nameservers",
            provider: cfg.purchaseProvider,
            providerState: cfg.purchaseProvider === "simulated" ? { sim: { scenario: "success" } } : {},
            createdById: adminUserId,
            costs: {
              create: { ...cost, periodFrom: purchasedAt, expiresAtAfter: expiresAt, vendorSubscriptionId: effective.subscriptionId || null, planCode: effective.planCode, createdById: adminUserId },
            },
          },
        });
        if (request) {
          await tx.vendorDomainRequest.update({
            where: { id: request.id },
            data: { configuredDomain: hostname, confirmedAt: request.confirmedAt || now, status: "IN_PROGRESS", ...(serviceId && !request.serviceId ? { serviceId } : {}) },
          });
        }
        await audit(tx, created.id, "purchase_confirmed", {
          actorUserId: adminUserId,
          toStatus: "PURCHASED",
          message: `Achiziție confirmată: ${hostname}, expiră ${expiresAt.toISOString().slice(0, 10)}`,
          details: { amountCents: cost.amountCents, currency: cost.currency, provider: cfg.purchaseProvider },
        });
        return created;
      });
      return { domain, duplicate: false };
    } catch (error) {
      if (isP2002(error)) {
        const target = String(error?.meta?.target || "");
        if (target.includes("serviceId") || target.includes("one_active")) throw new DomainError(409, "store_has_domain", "Magazinul are deja un domeniu propriu.");
        if (target.includes("domainRequestId")) throw new DomainError(409, "request_has_domain", "Solicitarea are deja un domeniu.");
        throw new DomainError(409, "domain_taken", "Domeniul este deja înregistrat în Artfest.");
      }
      throw error;
    }
  });
}

/* ---------- editarea datelor generale ---------- */

export async function updateDomain({ db = defaultPrisma, id, input, adminUserId = null, env = process.env, now = new Date() }) {
  return withDomainTables(db, async () => {
    const domain = await db.vendorDomain.findUnique({ where: { id } });
    if (!domain) throw notFound();
    const data = {};
    const changes = [];
    const notConnectedYet = ["PURCHASED", "DISCONNECTED", "ERROR"].includes(domain.techStatus) && !domain.connectedAt;

    if (input.notes !== undefined) {
      data.notes = input.notes ? String(input.notes).slice(0, 5000) : null;
      changes.push("notițe");
    }
    if (input.registrantName !== undefined) {
      const name = String(input.registrantName || "").trim();
      if (name.length < 2) throw new DomainError(400, "invalid_registrant", "Completează numele titularului.");
      data.registrantName = name.slice(0, 200);
      changes.push("titular");
    }
    if (input.registrantVerified !== undefined) {
      data.registrantVerified = input.registrantVerified === true;
      changes.push("titular verificat");
    }
    if (input.wwwEnabled !== undefined) {
      if (!notConnectedYet) throw new DomainError(409, "already_connected", "Aliasul www se poate schimba doar înainte de conectare.");
      data.wwwEnabled = input.wwwEnabled === true;
      changes.push("www");
    }
    if (input.dnsMode !== undefined) {
      if (!["vercel_nameservers", "external_records"].includes(input.dnsMode)) throw new DomainError(400, "invalid_input", "Modul DNS nu este valid.");
      if (domain.techStatus === "CONNECTED") throw new DomainError(409, "already_connected", "Modul DNS nu se schimbă pe un domeniu conectat. Deconectează-l întâi.");
      // schimbarea nameserverelor: doar pe baza ultimei verificări DNS „curate” (nu a unei confirmări)
      if (input.dnsMode === "vercel_nameservers" && isAssessment(domain.existingRecords) && !allowsNameserverChange(domain.existingRecords)) {
        throw nameserversNotAllowed(domain.existingRecords);
      }
      data.dnsMode = input.dnsMode;
      changes.push("mod DNS");
    }
    if (input.simulationScenario !== undefined) {
      if (domain.provider !== "simulated") throw new DomainError(409, "not_simulated", "Scenariul se poate alege doar pentru domeniile simulate.");
      if (!simulationAllowed(env)) throw new DomainError(409, "simulation_not_allowed", "Simularea nu este disponibilă pe serverul de producție.");
      const { SIM_SCENARIOS } = await import("./providers/simulatedProvider.js");
      if (!SIM_SCENARIOS.includes(input.simulationScenario)) throw new DomainError(400, "invalid_input", "Scenariu necunoscut.");
      data.providerState = { ...(domain.providerState || {}), sim: { scenario: input.simulationScenario } };
      changes.push(`scenariu simulare: ${input.simulationScenario}`);
    }
    if (input.serviceId !== undefined) {
      if (domain.publicationApprovedAt) throw new DomainError(409, "publication_approved", "Retrage întâi aprobarea publicării, apoi schimbă magazinul.");
      if (input.serviceId) await assertStoreFree(db, { vendorId: domain.vendorId, serviceId: input.serviceId, exceptDomainId: domain.id });
      data.serviceId = input.serviceId || null;
      changes.push("magazin");
    }
    if (!changes.length) return { domain };
    try {
      const updated = await db.vendorDomain.update({ where: { id }, data });
      await audit(db, id, "updated", { actorUserId: adminUserId, message: `Modificat: ${changes.join(", ")}` });
      return { domain: updated };
    } catch (error) {
      if (isP2002(error)) throw new DomainError(409, "store_has_domain", "Magazinul are deja un domeniu propriu.");
      throw error;
    }
  });
}

/* ---------- operațiunile tehnice (serializate per domeniu) ---------- */

async function withOperationLock(db, id, now, run) {
  const domain = await db.vendorDomain.findUnique({ where: { id } });
  if (!domain) throw notFound();
  const lockId = crypto.randomUUID();
  const { count } = await db.vendorDomain.updateMany({
    where: { id, OR: [{ operationLockId: null }, { operationLockedAt: { lt: new Date(now.getTime() - LOCK_MS) } }] },
    data: { operationLockId: lockId, operationLockedAt: now },
  });
  if (!count) throw new DomainError(409, "operation_in_progress", "O operațiune pe acest domeniu este deja în curs. Așteaptă câteva secunde și reîncarcă fișa.");
  try {
    return await run(await db.vendorDomain.findUnique({ where: { id } }));
  } finally {
    await db.vendorDomain.updateMany({ where: { id, operationLockId: lockId }, data: { operationLockId: null, operationLockedAt: null } });
  }
}

function nameserversNotAllowed(assessment) {
  return new DomainError(
    409,
    "nameservers_not_allowed",
    `Schimbarea nameserverelor nu este permisă: ${DNS_STATUS_LABELS[assessment.status].toLowerCase()}. Se păstrează furnizorul DNS actual (înregistrări A / CNAME).`,
    { dnsCheck: { status: assessment.status, reasons: assessment.reasons } }
  );
}

/**
 * Verifică serviciile DNS existente și aplică regula: dacă domeniul are servicii (MX / TXT / site / www) sau
 * situația e neclară, metoda devine „furnizorul DNS actual” (fără schimbarea nameserverelor). Doar citire DNS.
 */
async function assessAndApplyMode(db, domain, infra, { adminUserId, now }) {
  const raw = await infra.probe.inspectDomain(domain.hostname);
  const assessment = assessDns(raw, { expectedNameservers: infra.provider.nameservers, now });
  const previous = isAssessment(domain.existingRecords) ? domain.existingRecords.status : null;
  const mustSwitch = domain.dnsMode === "vercel_nameservers" && !allowsNameserverChange(assessment);
  const updated = await db.vendorDomain.update({
    where: { id: domain.id },
    data: { existingRecords: assessment, ...(mustSwitch ? { dnsMode: "external_records", nameserversConfirmedAt: null, nameserversConfirmedBy: null } : {}) },
  });
  if (mustSwitch) {
    await audit(db, domain.id, "dns_mode_switched", {
      actorUserId: adminUserId,
      message: `${DNS_STATUS_LABELS[assessment.status]}: se păstrează furnizorul DNS actual; nameserverele nu se schimbă.`,
      details: { status: assessment.status, reasons: assessment.reasons, failures: assessment.failures },
    });
  } else if (previous !== assessment.status) {
    await audit(db, domain.id, "dns_checked", { actorUserId: adminUserId, message: `Verificare DNS: ${DNS_STATUS_LABELS[assessment.status]}.`, details: { status: assessment.status, reasons: assessment.reasons } });
  }
  return { domain: updated, assessment, switched: mustSwitch };
}

/** Execută verificarea, salvează rezultatul + auditul. Erorile furnizorului devin ERROR cu mesaj clar. */
async function applyEvaluation(db, domain, { infra, action, adminUserId, now }) {
  const from = domain.techStatus;
  let result;
  try {
    result = await evaluateConnection({ domain, provider: infra.provider, probe: infra.probe });
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    const message = errorMessage(error.code);
    await db.vendorDomain.update({
      where: { id: domain.id },
      data: {
        techStatus: "ERROR",
        lastErrorCode: error.code,
        lastError: message,
        lastCheckedAt: now,
        providerState: { ...(domain.providerState || {}), sim: infra.simState() ?? domain.providerState?.sim },
      },
    });
    await audit(db, domain.id, action, { actorUserId: adminUserId, fromStatus: from, toStatus: "ERROR", message, details: { code: error.code, status: error.status, retryAfter: error.retryAfter } });
    return { status: "ERROR", errorCode: error.code, message };
  }

  const verificationFailed = result.techStatus === "NEEDS_VERIFICATION";
  const updated = await db.vendorDomain.update({
    where: { id: domain.id },
    data: {
      techStatus: result.techStatus,
      ...result.patch,
      providerProjectRef: result.state.projectRef,
      providerState: { ...result.state, sim: infra.simState() ?? undefined },
      lastCheckedAt: now,
      lastErrorCode: verificationFailed ? "verification_failed" : null,
      lastError: verificationFailed ? errorMessage("verification_failed") : null,
      ...(result.techStatus === "CONNECTED" && !domain.connectedAt ? { connectedAt: now } : {}),
    },
  });
  if (result.techStatus === "CONNECTED" && domain.domainRequestId) {
    await db.vendorDomainRequest.updateMany({ where: { id: domain.domainRequestId, status: { not: "COMPLETED" } }, data: { status: "COMPLETED", completedAt: now } });
  }
  await audit(db, domain.id, action, {
    actorUserId: adminUserId,
    fromStatus: from,
    toStatus: result.techStatus,
    message: TECH_STATUS_LABELS[result.techStatus],
    details: { configuredBy: result.state.configuredBy ?? null, observedNameservers: result.state.observedNameservers ?? null },
  });
  return { status: result.techStatus, domain: updated };
}

/**
 * „Conectează domeniul”. Pentru o conectare nouă verifică abonamentul și limita, apoi serviciile DNS existente:
 * domeniu nou => nameserverele Vercel; servicii existente / situație neclară => furnizorul DNS actual (A + CNAME).
 */
export async function connectDomain({ db = defaultPrisma, id, adminUserId = null, env = process.env, deps = {}, now = new Date() }) {
  return withDomainTables(db, () =>
    withOperationLock(db, id, now, async (domain) => {
      if (!domain.serviceId) throw new DomainError(409, "store_required", "Asociază întâi domeniul cu magazinul furnizorului.");
      const reconnect = domain.techStatus === "DISCONNECTED";
      if (!domain.connectedAt || reconnect) await assertPlanAllows(db, domain.vendorId, { exceptDomainId: domain.id, now });
      if (reconnect) await assertStoreFree(db, { vendorId: domain.vendorId, serviceId: domain.serviceId, exceptDomainId: domain.id });

      const infra = infraFor(domain, { env, deps });
      const { switched } = await assessAndApplyMode(db, domain, infra, { adminUserId, now });

      if (reconnect) {
        try {
          await db.vendorDomain.update({ where: { id }, data: { techStatus: "PURCHASED", disconnectedAt: null, disconnectReason: null } });
        } catch (error) {
          if (isP2002(error)) throw new DomainError(409, "store_has_domain", "Magazinul are deja alt domeniu propriu.");
          throw error;
        }
      }
      const fresh = await db.vendorDomain.findUnique({ where: { id } });
      const result = await applyEvaluation(db, fresh, { infra, action: reconnect ? "reconnect" : "connect", adminUserId, now });
      return { ...result, dnsMode: fresh.dnsMode, dnsModeSwitched: switched };
    })
  );
}

/** „Verifică din nou”: aceeași evaluare, fără condițiile unei conectări noi. */
export async function checkDomain({ db = defaultPrisma, id, adminUserId = null, env = process.env, deps = {}, now = new Date() }) {
  return withDomainTables(db, () =>
    withOperationLock(db, id, now, async (domain) => {
      if (domain.techStatus === "DISCONNECTED") throw new DomainError(409, "disconnected", "Domeniul este deconectat. Folosește „Conectează domeniul”.");
      if (domain.techStatus === "PURCHASED" && !domain.providerProjectRef) throw new DomainError(409, "not_connected", "Domeniul nu a fost încă conectat. Apasă „Conectează domeniul”.");
      const infra = infraFor(domain, { env, deps });
      // până la conectare, metoda nameserverelor se reverifică la fiecare pas (servicii apărute între timp)
      let current = domain;
      let switched = false;
      if (domain.dnsMode === "vercel_nameservers" && domain.techStatus !== "CONNECTED") {
        ({ domain: current, switched } = await assessAndApplyMode(db, domain, infra, { adminUserId, now }));
      }
      const result = await applyEvaluation(db, current, { infra, action: "check", adminUserId, now });
      return { ...result, dnsMode: current.dnsMode, dnsModeSwitched: switched };
    })
  );
}

/** „Am configurat nameserverele”: se consemnează + se verifică TEHNIC. Confirmarea nu conectează singură domeniul. */
export async function confirmNameservers({ db = defaultPrisma, id, adminUserId = null, env = process.env, deps = {}, now = new Date() }) {
  return withDomainTables(db, () =>
    withOperationLock(db, id, now, async (domain) => {
      if (domain.dnsMode !== "vercel_nameservers") throw new DomainError(409, "wrong_dns_mode", "Domeniul nu folosește nameserverele Vercel.");
      if (!domain.providerProjectRef) throw new DomainError(409, "not_connected", "Apasă întâi „Conectează domeniul”.");
      const infra = infraFor(domain, { env, deps });
      // ultima verificare înainte de schimbare: servicii existente / situație neclară => refuz, fără excepții
      const { assessment, switched } = await assessAndApplyMode(db, domain, infra, { adminUserId, now });
      if (switched || !allowsNameserverChange(assessment)) throw nameserversNotAllowed(assessment);
      infra.markNameserversSet();
      const marked = await db.vendorDomain.update({ where: { id }, data: { nameserversConfirmedAt: now, nameserversConfirmedBy: adminUserId } });
      await audit(db, id, "nameservers_confirmed", { actorUserId: adminUserId, message: "Adminul a confirmat schimbarea nameserverelor la RoTLD. Urmează verificarea tehnică." });
      return applyEvaluation(db, marked, { infra, action: "check", adminUserId, now });
    })
  );
}

/** Deconectare definitivă, separată de suspendarea publicării: confirmată prin domeniu și auditată. */
export async function disconnectDomain({ db = defaultPrisma, id, adminUserId = null, confirmHostname, reason, env = process.env, deps = {}, now = new Date() }) {
  return withDomainTables(db, () =>
    withOperationLock(db, id, now, async (domain) => {
      if (domain.techStatus === "DISCONNECTED") return { status: "DISCONNECTED", domain, duplicate: true };
      if (String(confirmHostname || "").trim().toLowerCase() !== domain.hostname) {
        throw new DomainError(400, "confirmation_mismatch", `Pentru confirmare, scrie exact domeniul: ${domain.hostname}.`);
      }
      const why = String(reason || "").trim();
      if (why.length < 3) throw new DomainError(400, "reason_required", "Scrie motivul deconectării (rămâne în istoric).");

      if (domain.providerProjectRef) {
        const infra = infraFor(domain, { env, deps });
        try {
          if (domain.wwwEnabled) await infra.provider.removeProjectDomain(`www.${domain.hostname}`);
          await infra.provider.removeProjectDomain(domain.hostname);
        } catch (error) {
          if (!(error instanceof ProviderError)) throw error;
          const message = errorMessage(error.code);
          await audit(db, id, "disconnect_failed", { actorUserId: adminUserId, fromStatus: domain.techStatus, message, details: { code: error.code } });
          throw new DomainError(502, error.code, `Deconectarea nu a reușit. ${message}`);
        }
        if (domain.provider === "simulated") {
          await db.vendorDomain.update({ where: { id }, data: { providerState: { ...(domain.providerState || {}), sim: infra.simState() } } });
        }
      }
      const updated = await db.vendorDomain.update({
        where: { id },
        data: {
          techStatus: "DISCONNECTED",
          disconnectedAt: now,
          disconnectedById: adminUserId,
          disconnectReason: why.slice(0, 500),
          publicationApprovedAt: null,
          publicationApprovedBy: null,
          nameserversConfirmedAt: null,
          sslStatus: null,
          httpsStatus: null,
          wwwStatus: null,
          siteStatus: null,
        },
      });
      await audit(db, id, "disconnected", {
        actorUserId: adminUserId,
        fromStatus: domain.techStatus,
        toStatus: "DISCONNECTED",
        message: `Deconectat din proiectul magazinelor: ${why.slice(0, 300)}. Domeniul, titularul și DNS-ul furnizorului nu au fost modificate.`,
      });
      return { status: "DISCONNECTED", domain: updated };
    })
  );
}

/* ---------- publicarea pe domeniu ---------- */

async function publicationFor(db, domain, { env, now }) {
  const service = domain.serviceId ? await db.vendorService.findUnique({ where: { id: domain.serviceId }, select: SERVICE_SELECT }) : null;
  const { rights } = await vendorPlan(db, domain.vendorId, now);
  return publicationChecks({ domain, store: storeView(service), access: accessFrom(rights, env), now, realOnly: !simulationAllowed(env) });
}

export async function approvePublication({ db = defaultPrisma, id, adminUserId = null, env = process.env, now = new Date() }) {
  return withDomainTables(db, async () => {
    const domain = await db.vendorDomain.findUnique({ where: { id } });
    if (!domain) throw notFound();
    if (domain.publicationApprovedAt) return { domain, duplicate: true };
    const publication = await publicationFor(db, domain, { env, now });
    if (!publication.ready) {
      const missing = publication.checks.filter((c) => c.key !== "approval" && !c.ok);
      throw new DomainError(409, "publication_not_ready", `Publicarea nu poate fi aprobată încă: ${missing.map((c) => c.label.toLowerCase()).join("; ")}.`, { checks: publication.checks });
    }
    const { count } = await db.vendorDomain.updateMany({
      where: { id, publicationApprovedAt: null, techStatus: "CONNECTED" },
      data: { publicationApprovedAt: now, publicationApprovedBy: adminUserId },
    });
    if (count) await audit(db, id, "publication_approved", { actorUserId: adminUserId, message: "Publicarea magazinului pe domeniu a fost aprobată." });
    return { domain: await db.vendorDomain.findUnique({ where: { id } }) };
  });
}

/** Suspendarea MANUALĂ a publicării (domeniul rămâne conectat tehnic; nimic nu se șterge). */
export async function revokePublication({ db = defaultPrisma, id, adminUserId = null, reason = null }) {
  return withDomainTables(db, async () => {
    const domain = await db.vendorDomain.findUnique({ where: { id } });
    if (!domain) throw notFound();
    if (!domain.publicationApprovedAt) return { domain, duplicate: true };
    const updated = await db.vendorDomain.update({ where: { id }, data: { publicationApprovedAt: null, publicationApprovedBy: null } });
    await audit(db, id, "publication_revoked", {
      actorUserId: adminUserId,
      message: `Publicarea pe domeniu a fost retrasă${reason ? `: ${String(reason).slice(0, 300)}` : ""}. Domeniul rămâne conectat; magazinul și datele se păstrează.`,
    });
    return { domain: updated };
  });
}

/* ---------- costuri, reînnoiri, documente ---------- */

/** Reînnoire plătită MANUAL la RoTLD: cost nou + noua dată de expirare. Istoricul anterior rămâne. */
export async function recordRenewal({ db = defaultPrisma, id, input, adminUserId = null, now = new Date() }) {
  return withDomainTables(db, async () => {
    const domain = await db.vendorDomain.findUnique({ where: { id } });
    if (!domain) throw notFound();
    const newExpiresAt = parseDate(input.newExpiresAt, "noua dată de expirare", { required: true });
    const cost = costData(input, { kind: "RENEWAL", now });
    const duplicate = await db.vendorDomainCost.findUnique({ where: { domainId_idempotencyKey: { domainId: id, idempotencyKey: cost.idempotencyKey } } });
    if (duplicate) return { cost: duplicate, duplicate: true };
    if (newExpiresAt <= domain.expiresAt) throw new DomainError(400, "invalid_dates", "Noua dată de expirare trebuie să fie după data de expirare actuală.");

    const { effective } = await vendorPlan(db, domain.vendorId, now);
    try {
      const created = await db.$transaction(async (tx) => {
        const row = await tx.vendorDomainCost.create({
          data: { ...cost, domainId: id, periodFrom: domain.expiresAt, expiresAtAfter: newExpiresAt, vendorSubscriptionId: effective.subscriptionId || null, planCode: effective.planCode, createdById: adminUserId },
        });
        await tx.vendorDomain.update({ where: { id }, data: { expiresAt: newExpiresAt } });
        await audit(tx, id, "renewal_recorded", {
          actorUserId: adminUserId,
          message: `Reînnoire înregistrată: expiră ${newExpiresAt.toISOString().slice(0, 10)} (anterior ${domain.expiresAt.toISOString().slice(0, 10)}).`,
          details: { amountCents: cost.amountCents, currency: cost.currency },
        });
        return row;
      });
      return { cost: created };
    } catch (error) {
      if (isP2002(error)) return { cost: await db.vendorDomainCost.findUnique({ where: { domainId_idempotencyKey: { domainId: id, idempotencyKey: cost.idempotencyKey } } }), duplicate: true };
      throw error;
    }
  });
}

/** Corecția unui cost: rând NOU care îl înlocuiește în totaluri; originalul rămâne în istoric. */
export async function correctCost({ db = defaultPrisma, costId, input, adminUserId = null, now = new Date() }) {
  return withDomainTables(db, async () => {
    const original = await db.vendorDomainCost.findUnique({ where: { id: costId }, include: { correction: { select: { id: true } } } });
    if (!original) throw new DomainError(404, "cost_not_found", "Costul nu există.");
    if (original.correction) throw new DomainError(409, "already_corrected", "Costul are deja o corecție. Corectează ultima variantă.");
    const reason = String(input.reason || "").trim();
    if (reason.length < 3) throw new DomainError(400, "reason_required", "Scrie motivul corecției.");
    // fără cost Artfest explicit: urmează noua sumă dacă Artfest suporta tot, altfel se plafonează la ea
    let artfestCost = input.artfestCost;
    if (artfestCost === undefined || artfestCost === null || artfestCost === "") {
      const newAmount = input.amount === undefined ? original.amountCents : parseAmountToCents(input.amount);
      artfestCost =
        newAmount === null
          ? undefined
          : formatCents(original.artfestCostCents === original.amountCents ? newAmount : Math.min(original.artfestCostCents, newAmount));
    }
    const cost = costData(
      { ...original, amount: formatCents(original.amountCents), ...input, artfestCost, idempotencyKey: input.idempotencyKey || `corr-${costId}` },
      { kind: original.kind, now }
    );
    try {
      const created = await db.vendorDomainCost.create({
        data: {
          ...cost,
          domainId: original.domainId,
          supersedesId: original.id,
          periodFrom: original.periodFrom,
          expiresAtAfter: original.expiresAtAfter,
          vendorSubscriptionId: original.vendorSubscriptionId,
          planCode: original.planCode,
          docsStatus: original.docsStatus === "VERIFIED" ? "UPLOADED" : original.docsStatus,
          notes: `Corecție: ${reason}${cost.notes ? `\n${cost.notes}` : ""}`.slice(0, 5000),
          createdById: adminUserId,
        },
      });
      await audit(db, original.domainId, "cost_corrected", { actorUserId: adminUserId, message: `Cost corectat (${reason.slice(0, 200)}).`, details: { from: original.id, to: created.id } });
      return { cost: created };
    } catch (error) {
      if (isP2002(error)) throw new DomainError(409, "already_corrected", "Costul are deja o corecție.");
      throw error;
    }
  });
}

/** Tipul real al fișierului din primii octeți (nu din numele / tipul trimis de browser). */
export function detectDocumentType(buffer) {
  if (!buffer || buffer.length < 4) return null;
  if (buffer.subarray(0, 5).toString("latin1") === "%PDF-") return { mimeType: "application/pdf", ext: "pdf" };
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return { mimeType: "image/png", ext: "png" };
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return { mimeType: "image/jpeg", ext: "jpg" };
  return null;
}

const safeFileName = (name, ext) => {
  const base = String(name || "document").split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f"<>|:*?]/g, "").trim().slice(0, 150) || "document";
  return /\.[a-z0-9]{2,4}$/i.test(base) ? base : `${base}.${ext}`;
};

export async function uploadCostDocument({ db = defaultPrisma, costId, kind, file, adminUserId = null }) {
  return withDomainTables(db, async () => {
    const cost = await db.vendorDomainCost.findUnique({ where: { id: costId } });
    if (!cost) throw new DomainError(404, "cost_not_found", "Costul nu există.");
    if (!["INVOICE", "PAYMENT_PROOF", "OTHER"].includes(kind)) throw new DomainError(400, "invalid_input", "Tipul documentului nu este valid.");
    if (!file?.buffer?.length) throw new DomainError(400, "file_required", "Alege fișierul.");
    if (file.buffer.length > MAX_DOCUMENT_BYTES) throw new DomainError(413, "file_too_large", "Fișierul depășește 10 MB.");
    const type = detectDocumentType(file.buffer);
    if (!type) throw new DomainError(415, "unsupported_file", "Sunt acceptate doar PDF, JPG și PNG.");
    const sha256 = crypto.createHash("sha256").update(file.buffer).digest("hex");

    let document;
    try {
      document = await db.vendorDomainDocument.create({
        data: {
          domainId: cost.domainId,
          costId,
          kind,
          fileName: safeFileName(file.originalname, type.ext),
          mimeType: type.mimeType,
          sizeBytes: file.buffer.length,
          sha256,
          content: file.buffer,
          uploadedById: adminUserId,
        },
        select: { id: true, kind: true, fileName: true, mimeType: true, sizeBytes: true, createdAt: true },
      });
    } catch (error) {
      if (!isP2002(error)) throw error;
      const same = await db.vendorDomainDocument.findUnique({
        where: { costId_sha256: { costId, sha256 } },
        select: { id: true, kind: true, fileName: true, mimeType: true, sizeBytes: true, createdAt: true },
      });
      return { document: same, duplicate: true };
    }
    if (["MISSING", "REJECTED"].includes(cost.docsStatus)) await db.vendorDomainCost.update({ where: { id: costId }, data: { docsStatus: "UPLOADED" } });
    await audit(db, cost.domainId, "document_uploaded", { actorUserId: adminUserId, message: `Document încărcat: ${document.fileName}`, details: { costId, kind, sizeBytes: document.sizeBytes } });
    return { document };
  });
}

/** Documentul (doar Admin, prin rută autorizată). Accesul se jurnalizează. */
export async function readCostDocument({ db = defaultPrisma, documentId, adminUserId = null }) {
  return withDomainTables(db, async () => {
    const document = await db.vendorDomainDocument.findUnique({ where: { id: documentId } });
    if (!document) throw new DomainError(404, "document_not_found", "Documentul nu există.");
    await audit(db, document.domainId, "document_downloaded", { actorUserId: adminUserId, message: `Document descărcat: ${document.fileName}` });
    return document;
  });
}

export async function setDocsStatus({ db = defaultPrisma, costId, status, adminUserId = null, now = new Date() }) {
  return withDomainTables(db, async () => {
    if (!["VERIFIED", "REJECTED", "UPLOADED"].includes(status)) throw new DomainError(400, "invalid_input", "Status invalid.");
    const cost = await db.vendorDomainCost.findUnique({ where: { id: costId }, include: { _count: { select: { documents: true } } } });
    if (!cost) throw new DomainError(404, "cost_not_found", "Costul nu există.");
    if (status === "VERIFIED" && !cost._count.documents) throw new DomainError(409, "documents_missing", "Încarcă întâi factura sau dovada plății.");
    const updated = await db.vendorDomainCost.update({
      where: { id: costId },
      data: { docsStatus: status, docsVerifiedAt: status === "VERIFIED" ? now : null, docsVerifiedById: status === "VERIFIED" ? adminUserId : null },
    });
    await audit(db, cost.domainId, "documents_reviewed", { actorUserId: adminUserId, message: `Documente contabile: ${status}` });
    return { cost: updated };
  });
}

/* ---------- evidența financiară ---------- */

const effectiveDate = (c) => c.paidAt || c.invoiceDate || c.createdAt;

function addTo(map, key, currency, cents) {
  const bucket = (map[key] ||= {});
  bucket[currency] = (bucket[currency] || 0) + cents;
}

async function activeCosts(db) {
  return db.vendorDomainCost.findMany({
    where: { correction: { is: null } },
    include: { domain: { select: { id: true, hostname: true, vendorId: true, vendor: { select: { displayName: true } } } } },
    orderBy: { createdAt: "asc" },
    take: 20000,
  });
}

export async function financeSummary({ db = defaultPrisma, from, to, now = new Date() } = {}) {
  return withDomainTables(db, async () => {
    const start = from ? new Date(from) : new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
    const end = to ? new Date(to) : now;
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) throw new DomainError(400, "invalid_period", "Perioada nu este validă.");
    const endInclusive = new Date(end.getTime() + (to && String(to).length === 10 ? DAY_MS - 1 : 0));

    const costs = await activeCosts(db);
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const yearStart = new Date(Date.UTC(now.getUTCFullYear(), 0, 1));

    const totals = { period: {}, month: {}, year: {}, byKind: {}, byVendor: {}, byPlan: {} };
    const vendorNames = {};
    for (const c of costs) {
      const d = effectiveDate(c);
      const cents = c.artfestCostCents;
      if (d >= monthStart && d <= now) addTo(totals, "month", c.currency, cents);
      if (d >= yearStart && d <= now) addTo(totals, "year", c.currency, cents);
      if (d < start || d > endInclusive) continue;
      addTo(totals, "period", c.currency, cents);
      addTo(totals.byKind, c.kind, c.currency, cents);
      addTo(totals.byVendor, c.domain.vendorId, c.currency, cents);
      addTo(totals.byPlan, c.planCode || "necunoscut", c.currency, cents);
      vendorNames[c.domain.vendorId] = c.domain.vendor?.displayName || "Furnizor";
    }

    const missingDocs = costs
      .filter((c) => c.docsStatus === "MISSING" || c.docsStatus === "REJECTED")
      .map((c) => ({ costId: c.id, domainId: c.domain.id, hostname: c.domain.hostname, kind: c.kind, docsStatus: c.docsStatus, amountCents: c.amountCents, currency: c.currency }));

    // reînnoirile următoare (12 luni): ultimul cost al domeniului ca estimare + eligibilitatea
    const horizon = new Date(now.getTime() + 365 * DAY_MS);
    const upcomingDomains = await db.vendorDomain.findMany({
      where: { techStatus: { not: "DISCONNECTED" }, expiresAt: { lte: horizon } },
      select: { id: true, hostname: true, vendorId: true, expiresAt: true, domainRequestId: true, domainRequest: { select: { source: true } }, vendor: { select: { displayName: true } } },
      orderBy: { expiresAt: "asc" },
      take: 2000,
    });
    const lastByDomain = {};
    const purchaseByDomain = {};
    for (const c of costs) {
      lastByDomain[c.domain.id] = c;
      if (c.kind === "PURCHASE") purchaseByDomain[c.domain.id] = c;
    }
    const subsByVendor = {};
    const upcoming = [];
    const estimate = { all: {}, artfest: {} };
    for (const d of upcomingDomains) {
      subsByVendor[d.vendorId] ||= await subscriptionsOf(db, d.vendorId);
      // aceeași regulă ca pe ecranul domeniului: domeniile deținute / achitate de furnizor nu sunt incluse
      const included = isIncludedDomain({ domainRequestId: d.domainRequestId, requestSource: d.domainRequest?.source, purchaseArtfestCostCents: purchaseByDomain[d.id]?.artfestCostCents });
      const renewal = renewalEligibility({ subscriptions: subsByVendor[d.vendorId], dueAt: d.expiresAt, included, now });
      const last = lastByDomain[d.id];
      if (last) {
        estimate.all[last.currency] = (estimate.all[last.currency] || 0) + last.amountCents;
        if (renewal.eligible) estimate.artfest[last.currency] = (estimate.artfest[last.currency] || 0) + last.amountCents;
      }
      upcoming.push({
        domainId: d.id,
        hostname: d.hostname,
        vendorName: d.vendor?.displayName || "Furnizor",
        expiresAt: d.expiresAt,
        estimatedCents: last?.amountCents ?? null,
        currency: last?.currency ?? null,
        eligibility: renewal.status,
        reason: renewal.reason,
      });
    }

    return {
      period: { from: start, to: endInclusive },
      totals: {
        period: totals.period,
        month: totals.month,
        year: totals.year,
        purchases: totals.byKind.PURCHASE || {},
        renewals: totals.byKind.RENEWAL || {},
      },
      byVendor: Object.entries(totals.byVendor).map(([vendorId, amounts]) => ({ vendorId, vendorName: vendorNames[vendorId], amounts })),
      byPlan: Object.entries(totals.byPlan).map(([planCode, amounts]) => ({ planCode, amounts })),
      missingDocs,
      upcoming,
      estimate,
      note: "Evidență operațională internă: nu generează înregistrări contabile și nu folosește SmartBill.",
    };
  });
}

const PAYMENT_LABELS = { company_card: "Card firmă", bank_transfer: "Transfer bancar", other: "Altă modalitate" };

export async function financeCsv({ db = defaultPrisma, from, to } = {}) {
  return withDomainTables(db, async () => {
    const start = from ? new Date(from) : null;
    const end = to ? new Date(new Date(to).getTime() + (String(to).length === 10 ? DAY_MS - 1 : 0)) : null;
    const costs = (await activeCosts(db)).filter((c) => {
      const d = effectiveDate(c);
      return (!start || d >= start) && (!end || d <= end);
    });
    const header = [
      "Data plății",
      "Domeniu",
      "Furnizor",
      "Tip",
      "Sumă",
      "Monedă",
      "Cost suportat Artfest",
      "Furnizor serviciu",
      "Număr factură",
      "Data facturii",
      "Beneficiar factură",
      "Modalitate plată",
      "Documente",
      "Plan",
      "Perioadă de la",
      "Expiră după",
      "Corecție a",
      "Notițe",
    ];
    const rows = costs.map((c) => [
      effectiveDate(c),
      c.domain.hostname,
      c.domain.vendor?.displayName || "",
      c.kind === "PURCHASE" ? "Achiziție" : "Reînnoire",
      formatCents(c.amountCents),
      c.currency,
      formatCents(c.artfestCostCents),
      c.serviceProvider,
      c.invoiceNumber || "",
      c.invoiceDate,
      c.invoiceBeneficiary || "",
      PAYMENT_LABELS[c.paymentMethod] || "",
      c.docsStatus,
      c.planCode || "",
      c.periodFrom,
      c.expiresAtAfter,
      c.supersedesId || "",
      c.notes || "",
    ]);
    return toCsv(header, rows);
  });
}

/* ---------- expirarea: notificări Admin (30 / 15 / 7 zile, la expirare) ---------- */

export async function runDomainExpiryNotifications({ db = defaultPrisma, now = new Date(), deps = {} } = {}) {
  if (!db?.vendorDomain) return { skipped: "tables_missing" };
  try {
    const domains = await db.vendorDomain.findMany({
      where: { techStatus: { not: "DISCONNECTED" }, expiresAt: { lte: new Date(now.getTime() + 31 * DAY_MS), gte: new Date(now.getTime() - 31 * DAY_MS) } },
      select: { id: true, vendorId: true, expiresAt: true },
      take: 1000,
    });
    let dispatched = 0;
    for (const d of domains) {
      const milestone = expiryMilestone(d.expiresAt, now);
      if (milestone === null) continue;
      // cheia include data expirării: după o reînnoire, notificările pornesc din nou pentru noua dată
      const refId = `${d.id}:${d.expiresAt.toISOString().slice(0, 10)}:${milestone}`;
      const result = await dispatchPlanServiceEvent({ db, kind: "domain_expiry", refId, vendorId: d.vendorId, now, deps });
      if (result.status === "SENT") dispatched += 1;
    }
    return { checked: domains.length, dispatched };
  } catch (error) {
    if (error?.code === "P2021" || error?.code === "P2022") return { skipped: "tables_missing" };
    throw error;
  }
}

/* ---------- public: domeniu -> magazin ---------- */

/**
 * Limita planului la SERVIRE (Pro: 1 magazin pe domeniu propriu, Business: 3), nu doar la cerere: după un
 * downgrade (Business -> Pro) rămân publice doar primele magazine aprobate (după data aprobării publicării);
 * celelalte devin „suspendate” - nimic nu se șterge, domeniile și configurațiile rămân, iar la revenirea pe
 * Business se servesc din nou automat. Participarea în marketplace nu se schimbă.
 * Plan fără limită cunoscută => fără restricție suplimentară (canPublish decide deja).
 */
export const KEEP_ACTIVE_ACTION = "vendor_keep_active";
export const EXISTING_DOMAIN_SOURCE = "vendor_existing";

/** Domeniile alese de furnizor să rămână active, cea mai recentă alegere prima (fără duplicate). */
async function keptDomainOrder(db, vendorId) {
  if (!db.vendorDomainEvent?.findMany) return [];
  const events = await db.vendorDomainEvent.findMany({
    where: { action: KEEP_ACTIVE_ACTION, domain: { vendorId: String(vendorId) } },
    select: { domainId: true },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 20,
  });
  return [...new Set(events.map((e) => e.domainId))];
}

/**
 * Furnizorul alege magazinul (domeniul) care rămâne public când planul permite mai puține magazine
 * (ex. Business -> Pro). Doar propriul domeniu, conectat și aprobat. Nu șterge și nu schimbă nimic altceva:
 * celelalte devin suspendate la servire și revin automat la un plan cu mai multe locuri. Auditat.
 */
export async function chooseKeptStore({ db = defaultPrisma, vendorId, domainId, userId = null, now = new Date() }) {
  return withDomainTables(db, async () => {
    const domain = await db.vendorDomain.findFirst({
      where: { id: String(domainId), vendorId: String(vendorId) },
      select: { id: true, hostname: true, serviceId: true, techStatus: true, publicationApprovedAt: true, expiresAt: true },
    });
    if (!domain) throw notFound();
    if (domain.techStatus !== "CONNECTED" || !domain.publicationApprovedAt || !domain.serviceId || domain.expiresAt <= now) {
      throw new DomainError(409, "domain_not_publishable", "Poți alege doar un domeniu conectat și aprobat pentru publicare.");
    }
    await audit(db, domain.id, KEEP_ACTIVE_ACTION, { actorUserId: userId, message: `Furnizorul a ales să păstreze activ ${domain.hostname}.`, details: { chosenAt: now.toISOString() } });
    return { domainId: domain.id, hostname: domain.hostname };
  });
}

export async function withinPlanStoreLimit({ db, domain, planCode, env, now }) {
  const max = MAX_DOMAINS_BY_PLAN[planCode];
  if (!planCode || !max || !domain.vendorId) return true;
  const allowed = await planAllowedStoreServices({ db, vendorId: domain.vendorId, planCode, env, now });
  return allowed.includes(domain.serviceId);
}

/**
 * Magazinele (serviceId) publice pe domeniu propriu în limita planului, în ordinea regulii: alegerea
 * furnizorului (cea mai recentă primează), apoi ordinea aprobării. Folosită și de adresa individuală Artfest.
 */
export async function planAllowedStoreServices({ db, vendorId, planCode, env, now }) {
  const max = MAX_DOMAINS_BY_PLAN[planCode];
  if (!planCode || !max || !vendorId) return [];
  const domain = { vendorId };
  const rows = await db.vendorDomain.findMany({
    where: { vendorId: domain.vendorId, techStatus: "CONNECTED", publicationApprovedAt: { not: null }, serviceId: { not: null }, expiresAt: { gt: now } },
    select: { serviceId: true, provider: true, publicationApprovedAt: true, id: true },
    orderBy: [{ publicationApprovedAt: "asc" }, { id: "asc" }],
    take: 50,
  });
  // alegerea furnizorului (cea mai recentă primează), apoi ordinea aprobării
  const chosen = await keptDomainOrder(db, domain.vendorId);
  const rank = (row) => {
    const i = chosen.indexOf(row.id);
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  const ordered = [...rows].sort((a, b) => rank(a) - rank(b)); // sortare stabilă: restul rămân după aprobare
  const allowed = [];
  for (const row of ordered) {
    if (!simulationAllowed(env) && row.provider !== "vercel") continue;
    if (!allowed.includes(row.serviceId)) allowed.push(row.serviceId);
    if (allowed.length >= max) break;
  }
  return allowed;
}

/**
 * Hostul cererii -> magazinul publicat, DOAR dacă domeniul e conectat, aprobat, neexpirat și asociat.
 * Un domeniu necunoscut / neaprobat / deconectat întoarce „unknown” (niciodată magazinul altcuiva și
 * niciodată ciorne: resolvePublicStore servește doar versiunea publicată).
 */
export async function resolveStoreByHost({ db = defaultPrisma, host, env = process.env, now = new Date() }) {
  const parsed = hostnameFromRequestHost(host);
  if (!parsed || !db?.vendorDomain) return { state: "unknown" };
  try {
    const domain = await db.vendorDomain.findUnique({
      where: { hostname: parsed.hostname },
      select: { hostname: true, vendorId: true, serviceId: true, techStatus: true, publicationApprovedAt: true, expiresAt: true, wwwEnabled: true, provider: true },
    });
    if (
      !domain ||
      // pe producție, un domeniu verificat doar în simulare nu servește niciodată un magazin
      (!simulationAllowed(env) && domain.provider !== "vercel") ||
      domain.techStatus !== "CONNECTED" ||
      !domain.publicationApprovedAt ||
      !domain.serviceId ||
      domain.expiresAt <= now ||
      (parsed.www && !domain.wwwEnabled)
    ) {
      return { state: "unknown" };
    }
    const result = await resolvePublicStore(domain.serviceId, { db, env, now });
    if (result.state === "live" && !(await withinPlanStoreLimit({ db, domain, planCode: result.planCode, env, now }))) {
      return { state: "suspended", canonicalHost: domain.hostname, reason: "plan_store_limit" };
    }
    if (result.state === "live") return { state: "live", canonicalHost: domain.hostname, store: result.store, config: result.config, version: result.version, publishedAt: result.publishedAt, canCustomizeMenu: result.canCustomizeMenu, platformCredit: result.platformCredit !== false };
    if (result.state === "suspended") return { state: "suspended", canonicalHost: domain.hostname };
    return { state: "unknown" };
  } catch (error) {
    if (error?.code === "P2021" || error?.code === "P2022" || error?.status === 503) return { state: "unknown" };
    throw error;
  }
}
