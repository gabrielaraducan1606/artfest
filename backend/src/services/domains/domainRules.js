// backend/src/services/domains/domainRules.js
//
// Reguli PURE ale administrării domeniilor (fără DB, fără rețea): validarea domeniului, etapele afișate
// în Admin, verificările de publicare, eligibilitatea la reînnoire, notificările de expirare, CSV.
//
// Trei stări SEPARATE (cerință): statusul tehnic al domeniului (VendorDomain.techStatus), statusul
// comercial al abonamentului (VendorSubscription / plan efectiv) și publicarea magazinului
// (IndependentStore + aprobarea Admin). „Etapa” afișată în Admin se CALCULEAZĂ din ele, nu se scrie.

import { domainToASCII } from "node:url";
import { GRACE_DAYS } from "../effectivePlan.js";
import { RESERVED_SECOND_LEVEL_LABELS, RESERVED_SUFFIXES } from "../../config/domainsInfra.js";

export const DOMAIN_TLD = "ro"; // domeniile incluse sunt .ro, cumpărate manual la RoTLD
export const DAY_MS = 24 * 60 * 60 * 1000;
export const PAID_PLAN_CODES = Object.freeze(["pro", "business"]);
export const MAX_DOMAINS_BY_PLAN = Object.freeze({ pro: 1, business: 3 });

/**
 * Domeniile INCLUSE (achiziția plătită de Artfest) - decizie 2026-12-24:
 *  - o singură achiziție inclusă pe fiecare drept al planului, pe toată durata contului (nu per abonament);
 *  - anularea / reactivarea abonamentului, ștergerea magazinului, deconectarea domeniului sau schimbarea
 *    planului NU dau drepturi noi: se numără toate achizițiile incluse din istoric (inclusiv deconectate);
 *  - schimbarea planului nu dă domenii peste beneficiile planului curent (Business 3, Pro 1);
 *  - un domeniu nou cerut după folosirea dreptului se plătește separat (costul Artfest = 0 la înregistrare).
 * Istoricul: VendorDomain + VendorDomainCost (onDelete Restrict), deci numărarea nu cere câmpuri noi.
 * @param {{ max: number, includedPurchases: number, artfestCostCents: number }} input
 */
/**
 * Domeniu INCLUS (candidat la reînnoirea suportată de Artfest) - aceeași regulă pe ecranul domeniului și în
 * evidența financiară din Admin:
 *  - legat de o solicitare din abonament;
 *  - NU deținut deja de furnizor („Am deja un domeniu”, source = vendor_existing);
 *  - achiziția (costul curent, după corecturi) a fost suportată de Artfest (artfestCostCents > 0).
 * Fără cost de achiziție cunoscut: nu se consideră inclus automat (decizia rămâne a Adminului).
 */
export function isIncludedDomain({ domainRequestId, requestSource, purchaseArtfestCostCents }) {
  if (!domainRequestId) return false;
  if (requestSource === "vendor_existing") return false;
  return Number(purchaseArtfestCostCents) > 0;
}

export function includedPurchaseDecision({ max, includedPurchases, artfestCostCents }) {
  if (!(artfestCostCents > 0)) return { allowed: true, included: false };
  if (includedPurchases >= max) {
    return {
      allowed: false,
      included: true,
      code: "included_domain_used",
      message: `Dreptul la ${max === 1 ? "domeniul inclus a fost folosit" : `cele ${max} domenii incluse a fost folosit`} (${includedPurchases} ${includedPurchases === 1 ? "achiziție" : "achiziții"} în istoric). Un domeniu nou se înregistrează pe costul furnizorului (cost Artfest 0).`,
    };
  }
  return { allowed: true, included: true, remaining: max - includedPurchases - 1 };
}

export class DomainError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/* ---------- domeniul ---------- */

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Domeniul principal (apex), normalizat: litere mici, fără protocol / cale / port / punct final / „www.”.
 * Domeniile cu diacritice (IDN) se transformă în forma ASCII (xn--).
 * @returns {{ ok: true, hostname: string } | { ok: false, code: string, message: string }}
 */
// domeniile deja deținute de furnizor pot avea și alte extensii; sufixe de nivel doi uzuale (ex. com.ro)
const SECOND_LEVEL_SUFFIXES = new Set(["com.ro", "org.ro", "info.ro", "co.uk", "org.uk", "com.de", "co.at", "com.es"]);

/**
 * @param {string} value
 * @param {{ anyTld?: boolean }} [options] anyTld: domeniu existent al furnizorului (nu se cumpără prin Artfest)
 */
export function normalizeDomainHostname(value, { anyTld = false } = {}) {
  let raw = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/:\d+$/, "")
    .replace(/\.$/, "");
  if (!raw) return { ok: false, code: "domain_required", message: "Introdu domeniul (de exemplu atelierulmeu.ro)." };
  if (raw.startsWith("www.")) raw = raw.slice(4);
  if (/[^\x00-\x7f]/.test(raw)) raw = domainToASCII(raw);
  if (!raw) return { ok: false, code: "invalid_domain", message: "Domeniul nu are un format valid." };

  const labels = raw.split(".");
  if (raw.length > 253 || labels.length < 2 || !labels.every((l) => LABEL.test(l))) {
    return { ok: false, code: "invalid_domain", message: "Domeniul nu are un format valid (litere, cifre și cratimă, de exemplu atelierulmeu.ro)." };
  }
  if (anyTld) {
    if (!/^[a-z]{2,63}$/.test(labels.at(-1))) return { ok: false, code: "invalid_domain", message: "Extensia domeniului nu este validă." };
    const mainLabels = SECOND_LEVEL_SUFFIXES.has(labels.slice(-2).join(".")) ? 3 : 2;
    if (labels.length !== mainLabels) {
      return { ok: false, code: "subdomain_not_allowed", message: "Introdu domeniul principal (de exemplu atelierulmeu.ro), nu un subdomeniu." };
    }
    if (isReservedHostname(raw)) {
      return { ok: false, code: "reserved_domain", message: "Domeniul este rezervat infrastructurii Artfest și nu poate fi asociat unui magazin." };
    }
    return { ok: true, hostname: raw };
  }
  if (labels.at(-1) !== DOMAIN_TLD) {
    return { ok: false, code: "unsupported_tld", message: "Domeniile incluse în abonament sunt doar .ro (achiziționate la RoTLD)." };
  }
  if (labels.length !== 2) {
    return { ok: false, code: "subdomain_not_allowed", message: "Introdu domeniul principal (de exemplu atelierulmeu.ro), nu un subdomeniu." };
  }
  if (isReservedHostname(raw)) {
    return { ok: false, code: "reserved_domain", message: "Domeniul este rezervat infrastructurii Artfest și nu poate fi asociat unui magazin." };
  }
  return { ok: true, hostname: raw };
}

export function isReservedHostname(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/\.$/, "");
  if (!host) return true;
  if (RESERVED_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`))) return true;
  const labels = host.split(".");
  // artfest.<orice> (artfest.ro, artfest.com, ...) și subdomeniile lor
  return labels.length >= 2 && RESERVED_SECOND_LEVEL_LABELS.includes(labels.at(-2));
}

/**
 * Hostul unei cereri publice -> domeniul principal căutat (www.x.ro -> x.ro), sau null dacă e invalid.
 * Nu acceptă IP-uri, porturi ciudate sau domeniile rezervate (nu se servește nimic pe ele din această rută).
 */
export function hostnameFromRequestHost(value) {
  const raw = String(value ?? "").trim().toLowerCase();
  if (!raw || raw.length > 260 || /[\s,]/.test(raw)) return null;
  const host = raw.replace(/:\d+$/, "").replace(/\.$/, "");
  const result = normalizeDomainHostname(host);
  return result.ok ? { hostname: result.hostname, www: host.startsWith("www.") } : null;
}

/* ---------- statusuri și etape ---------- */

export const TECH_STATUS_LABELS = Object.freeze({
  PURCHASED: "Achiziționat – pregătit pentru conectare",
  CONNECTING: "În curs de conectare",
  NEEDS_VERIFICATION: "Necesită verificarea proprietății",
  AWAITING_NAMESERVERS: "Așteaptă configurarea nameserverelor",
  AWAITING_DNS: "Așteaptă propagarea DNS",
  AWAITING_SSL: "Așteaptă certificatul SSL",
  CONNECTED: "Conectat tehnic",
  ERROR: "Eroare de configurare",
  DISCONNECTED: "Deconectat",
});

// etapele din Admin (filtre + indicatori). Ordinea = ordinea fluxului.
export const STAGES = Object.freeze([
  ["NEW", "Solicitare nouă"],
  ["IN_DISCUSSION", "În discuție cu furnizorul"],
  ["CONFIRMED", "Domeniu confirmat"],
  ["PURCHASED", "Achiziționat"],
  ["CONNECTING", "În curs de conectare"],
  ["NEEDS_VERIFICATION", "Necesită verificarea proprietății"],
  ["AWAITING_NAMESERVERS", "Așteaptă nameserverele"],
  ["AWAITING_DNS", "Așteaptă propagarea DNS"],
  ["AWAITING_SSL", "Așteaptă certificatul SSL"],
  ["CONNECTED", "Conectat tehnic"],
  ["READY_TO_PUBLISH", "Pregătit pentru publicare"],
  ["ACTIVE", "Activ"],
  ["SUSPENDED", "Suspendat"],
  ["EXPIRED", "Expirat"],
  ["DISCONNECTED", "Deconectat"],
  ["ERROR", "Eroare de configurare"],
]);
export const STAGE_LABELS = Object.freeze(Object.fromEntries(STAGES));

/**
 * Etapa afișată. request = VendorDomainRequest (poate lipsi la un domeniu adăugat de Admin),
 * domain = VendorDomain (lipsește înainte de achiziție), publication = rezultatul publicationChecks().
 */
export function domainStage({ request = null, domain = null, publication = null, now = new Date() }) {
  if (!domain) {
    if (!request) return "NEW";
    if (request.confirmedAt) return "CONFIRMED";
    return request.status === "IN_PROGRESS" ? "IN_DISCUSSION" : "NEW";
  }
  if (domain.techStatus === "DISCONNECTED") return "DISCONNECTED";
  if (domain.expiresAt && new Date(domain.expiresAt) <= now) return "EXPIRED";
  if (domain.techStatus !== "CONNECTED") return domain.techStatus;
  if (publication?.live) return "ACTIVE";
  if (publication?.suspended) return "SUSPENDED";
  if (publication?.ready) return "READY_TO_PUBLISH";
  return "CONNECTED";
}

/* ---------- mesajele erorilor (ce trebuie făcut) ---------- */

export const ERROR_MESSAGES = Object.freeze({
  domain_in_use_elsewhere:
    "Domeniul este deja adăugat într-un alt proiect sau cont Vercel. Verifică dacă furnizorul l-a conectat în altă parte; după eliberarea lui (sau adăugarea înregistrării TXT de verificare) apasă „Verifică din nou”.",
  rate_limited: "Vercel a limitat temporar numărul de cereri. Reîncearcă peste un minut.",
  billing_required: "Contul Vercel are o problemă de plată. Actualizează metoda de plată în Vercel, apoi reîncearcă.",
  forbidden: "Tokenul Vercel nu are permisiunea necesară pentru proiectul magazinelor. Verifică permisiunile tokenului.",
  unauthorized: "Tokenul Vercel este invalid sau expirat. Generează unul nou în configurația serverului.",
  provider_unavailable: "Serviciul Vercel nu a răspuns. Nu s-a pierdut nimic: reîncearcă peste câteva minute.",
  invalid_request: "Vercel a refuzat cererea (domeniu invalid sau configurație incompatibilă). Verifică domeniul și setările proiectului.",
  verification_failed:
    "Proprietatea domeniului nu a fost confirmată. Adaugă la RoTLD / furnizorul DNS înregistrarea TXT afișată, apoi apasă „Verifică din nou”.",
  dns_lookup_failed: "Nu am putut interoga DNS-ul domeniului. Reîncearcă peste câteva minute.",
  unexpected: "Operațiunea nu a reușit dintr-un motiv neprevăzut. Reîncearcă; dacă eroarea persistă, verifică jurnalul domeniului.",
});

export const errorMessage = (code) => ERROR_MESSAGES[code] || ERROR_MESSAGES.unexpected;

/* ---------- verificările de publicare ---------- */

/**
 * Condițiile pentru ca magazinul să fie servit pe domeniu. Se recalculează la fiecare cerere.
 * input: { domain, store: { serviceId, vendorId, live, published }, access: { canPublish, isPaidPlan, inGrace },
 *          storeBuilderEnabled }
 * @returns {{ checks: Array<{key,label,ok,hint}>, ready: boolean, live: boolean, suspended: boolean }}
 */
export function publicationChecks({ domain, store = null, access = null, now = new Date(), realOnly = false }) {
  // realOnly (serverul de producție): verificările din simulare nu contează
  const real = !realOnly || domain?.provider === "vercel";
  const connected = real && domain?.techStatus === "CONNECTED";
  const checks = [
    {
      key: "store",
      label: "Domeniul este asociat magazinului corect",
      ok: Boolean(domain?.serviceId && store && store.serviceId === domain.serviceId && store.vendorId === domain.vendorId),
      hint: "Asociază domeniul cu magazinul furnizorului.",
    },
    {
      key: "plan",
      label: "Abonamentul este activ și include magazinul independent",
      ok: Boolean(access?.canPublish),
      hint: access?.isPaidPlan
        ? "Planul nu include încă publicarea magazinului independent (Store Builder: publicare oprită sau dreptul ownStorefront lipsă din plan)."
        : "Furnizorul nu are un abonament Pro sau Business activ.",
    },
    {
      key: "ownership",
      label: "Dreptul de folosință al domeniului a fost verificat",
      // titularul confirmat de Admin la RoTLD + proprietatea confirmată de furnizorul de găzduire
      ok: Boolean(real && domain?.registrantVerified && domain?.providerState?.verified === true),
      hint: !real ? "Domeniu creat în simulare: verificările simulate nu sunt valabile pe producție." : domain?.registrantVerified ? "Finalizează verificarea proprietății (butonul „Conectează domeniul” / „Verifică din nou”)." : "Verifică la RoTLD că titularul este furnizorul și marchează „Am verificat titularul”.",
    },
    {
      key: "dns",
      label: "DNS configurat corect",
      ok: connected,
      hint: "Finalizează conectarea tehnică (nameservere / înregistrări DNS).",
    },
    {
      key: "ssl",
      label: "Certificatul SSL este valid și HTTPS funcționează",
      ok: connected && domain?.sslStatus === "issued" && domain?.httpsStatus === "ok",
      hint: "Așteaptă emiterea certificatului, apoi „Verifică din nou”.",
    },
    {
      key: "version",
      label: "Există o versiune publicată a magazinului",
      ok: Boolean(store?.published),
      hint: "Furnizorul trebuie să publice o versiune din Store Builder.",
    },
    {
      key: "conditions",
      label: "Magazinul și contul furnizorului sunt active",
      ok: Boolean(store?.live),
      hint: "Magazinul sau contul furnizorului este inactiv.",
    },
    {
      key: "expiry",
      label: "Domeniul nu este expirat",
      ok: Boolean(domain?.expiresAt && new Date(domain.expiresAt) > now),
      hint: "Reînnoiește domeniul la RoTLD și introdu noua dată de expirare.",
    },
    {
      key: "approval",
      label: "Publicarea pe domeniu este aprobată de Artfest",
      ok: Boolean(domain?.publicationApprovedAt),
      hint: "Verifică magazinul, apoi apasă „Aprobă publicarea”.",
    },
  ];
  const before = checks.filter((c) => c.key !== "approval");
  const ready = before.every((c) => c.ok);
  const live = ready && checks.at(-1).ok;
  // conectat + aprobat, dar abonamentul nu mai permite: suspendat (nimic nu se șterge)
  const suspended = connected && Boolean(domain?.publicationApprovedAt) && !checks.find((c) => c.key === "plan").ok;
  // testMode: dreptul de publicare vine doar din mediul local / de test (nu din plan) — afișat în Admin
  return { checks, ready, live, suspended, testMode: Boolean(access?.publishTestMode) };
}

/* ---------- reînnoirea (docs/abonamente-domenii.md §2) ---------- */

const isPaidRow = (row) =>
  PAID_PLAN_CODES.includes(row?.plan?.code ?? row?.meta?.planCode) && Boolean(row?.stripeSubscriptionId) && Boolean(row?.meta?.lastPaidInvoiceId);

const RENEWING = new Set(["active", "past_due"]);

function addMonths(date, months) {
  const d = new Date(date);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

/**
 * Eligibilitatea reînnoirii suportate de Artfest, la scadența domeniului (dueAt).
 * Calcul OPERAȚIONAL din abonamentele sincronizate (perioadele plătite); decizia plății rămâne a Adminului.
 *  - abonament anual: activ la scadență;
 *  - abonament lunar: activ la scadență și achitat ≥ 6 luni consecutive înainte;
 *  - o plată recuperată în grație nu întrerupe continuitatea (golurile ≤ GRACE_DAYS se unesc);
 *  - doar domeniul inclus (legat de solicitarea din abonament); un domeniu suplimentar nu e inclus (§4).
 * Scadență viitoare + abonament care se reînnoiește: rezultat ESTIMAT (projected), reconfirmat la scadență.
 */
export function renewalEligibility({ subscriptions = [], dueAt, included = true, now = new Date() }) {
  const base = baseRenewalEligibility({ subscriptions, dueAt, included, now });
  return base.eligible ? withSubscriptionState(base, base.latestStatus) : strip(base);
}

const strip = ({ latestStatus, ...rest }) => rest;

/**
 * Reguli aprobate 2026-12-24 (fără efect retroactiv: eligibilitatea e doar informativă în Admin; reînnoirile și
 * achizițiile deja înregistrate nu se recalculează și nu se modifică):
 *  - abonament programat pentru anulare -> nicio reînnoire nouă suportată de Artfest; dacă anularea e retrasă,
 *    sincronizarea Stripe schimbă statusul și eligibilitatea se recalculează automat la următoarea afișare;
 *  - plată în reîncercare (past_due) -> „În așteptarea plății”: costul se suportă doar după încasare și
 *    reverificarea eligibilității. Plata recuperată păstrează continuitatea celor 6 luni (același abonament
 *    Stripe: perioada plătită se prelungește fără întrerupere).
 */
function withSubscriptionState(base, latestStatus) {
  const result = strip(base);
  if (latestStatus === "canceled_at_period_end") {
    return {
      status: "cancel_scheduled",
      eligible: false,
      reason: "Abonamentul este programat pentru anulare: Artfest nu suportă reînnoiri noi. Dacă furnizorul retrage anularea, eligibilitatea se recalculează automat.",
    };
  }
  if (latestStatus === "past_due") {
    return {
      status: "awaiting_payment",
      eligible: false,
      awaitingPayment: true,
      reason: "În așteptarea plății: reînnoirea abonamentului este în reîncercare la Stripe. Artfest suportă costul doar după confirmarea încasării și reverificarea eligibilității.",
    };
  }
  return result;
}

function baseRenewalEligibility({ subscriptions, dueAt, included, now }) {
  const due = new Date(dueAt);
  if (!included) return { status: "not_eligible", eligible: false, reason: "Domeniu suplimentar, neinclus în abonament: reînnoirea nu este suportată de Artfest." };

  const rows = subscriptions.filter(isPaidRow).map((r) => ({
    start: new Date(r.startAt).getTime(),
    end: new Date(r.endAt).getTime(),
    renewing: RENEWING.has(r.status),
    yearly: (r.meta?.period ?? r.plan?.interval) === "year",
    status: r.status,
  }));
  if (!rows.length) return { status: "not_eligible", eligible: false, reason: "Furnizorul nu are un abonament Pro sau Business achitat." };

  // perioade continue (golurile de cel mult GRACE_DAYS se unesc)
  const sorted = [...rows].sort((a, b) => a.start - b.start);
  const spans = [];
  for (const r of sorted) {
    const last = spans.at(-1);
    if (last && r.start <= last.end + GRACE_DAYS * DAY_MS) {
      last.end = Math.max(last.end, r.end);
      last.rows.push(r);
    } else spans.push({ start: r.start, end: r.end, rows: [r] });
  }

  const t = due.getTime();
  let span = spans.find((s) => s.start <= t && t <= s.end + GRACE_DAYS * DAY_MS);
  let projected = false;
  if (!span && t > now.getTime()) {
    // scadență viitoare: abonamentul curent se reînnoiește automat -> estimare
    const current = spans.find((s) => s.end >= now.getTime() && s.rows.some((r) => r.renewing && r.end >= now.getTime()));
    if (current && current.start <= t) {
      span = current;
      projected = true;
    }
  }
  if (!span) return { status: "not_eligible", eligible: false, reason: "Abonamentul nu este activ la data expirării domeniului." };

  const atDue = [...span.rows].reverse().find((r) => r.start <= t) || span.rows.at(-1);
  // starea ACTUALĂ a abonamentului din perioada continuă (anulare programată / plată în reîncercare)
  const latestStatus = [...span.rows].sort((a, b) => a.end - b.end).at(-1)?.status;
  if (atDue.yearly) {
    return projected
      ? { status: "projected_eligible", eligible: true, projected: true, latestStatus, reason: "Abonament anual: reînnoirea va fi inclusă dacă abonamentul este activ la scadență." }
      : { status: "eligible", eligible: true, latestStatus, reason: "Abonament anual activ la scadență." };
  }
  const sixMonthsBefore = addMonths(due, -6).getTime();
  if (span.start <= sixMonthsBefore) {
    return projected
      ? { status: "projected_eligible", eligible: true, projected: true, latestStatus, reason: "Abonament lunar: va avea peste 6 luni consecutive la scadență, dacă plățile continuă." }
      : { status: "eligible", eligible: true, latestStatus, reason: "Abonament lunar activ, achitat cel puțin 6 luni consecutive înainte de scadență." };
  }
  const months = Math.max(0, Math.floor((t - span.start) / (30.44 * DAY_MS)));
  return {
    status: "not_eligible",
    eligible: false,
    reason: `Abonament lunar cu doar ${months} ${months === 1 ? "lună" : "luni"} consecutive la scadență (sunt necesare 6).`,
  };
}

/* ---------- expirarea: notificările ---------- */

export const EXPIRY_MILESTONES = Object.freeze([30, 15, 7, 0]);

/** Pragul de notificare de acum (cel mai urgent atins), sau null. 0 = expirat. */
export function expiryMilestone(expiresAt, now = new Date()) {
  if (!expiresAt) return null;
  const daysLeft = Math.ceil((new Date(expiresAt).getTime() - now.getTime()) / DAY_MS);
  if (daysLeft <= 0) return daysLeft >= -30 ? 0 : null; // după 30 de zile de la expirare nu mai notificăm
  const hit = EXPIRY_MILESTONES.filter((m) => m > 0 && daysLeft <= m);
  return hit.length ? Math.min(...hit) : null;
}

/* ---------- bani și CSV ---------- */

/** „12,50” / „12.50” / „12” lei -> 1250 bani. null = invalid. */
export function parseAmountToCents(value) {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? Math.round(value * 100) : null;
  const raw = String(value ?? "").trim().replace(/\s/g, "").replace(",", ".");
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(raw)) return null;
  return Math.round(Number(raw) * 100);
}

export const formatCents = (cents) => (Number(cents || 0) / 100).toFixed(2);

/** Celulă CSV sigură pentru Excel: ghilimele + neutralizarea formulelor (=, +, -, @). */
export function csvCell(value) {
  let s = value === null || value === undefined ? "" : value instanceof Date ? value.toISOString().slice(0, 10) : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV cu „;” (Excel în limba română) și BOM UTF-8. */
export function toCsv(header, rows) {
  return `﻿${[header, ...rows].map((r) => r.map(csvCell).join(";")).join("\r\n")}\r\n`;
}
