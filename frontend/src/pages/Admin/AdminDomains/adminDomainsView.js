// src/pages/Admin/AdminDomains/adminDomainsView.js
//
// Funcții pure pentru „Administrare domenii” (Admin): etichete, tonuri, sume, formulare -> cereri.
// Fără JSX și fără apeluri API. Regulile reale (unicitate, eligibilitate, statusuri) sunt în backend:
// backend/src/services/domains/*.

export const STAGE_TONES = {
  NEW: "warn",
  IN_DISCUSSION: "info",
  CONFIRMED: "info",
  PURCHASED: "info",
  CONNECTING: "info",
  NEEDS_VERIFICATION: "bad",
  AWAITING_NAMESERVERS: "warn",
  AWAITING_DNS: "warn",
  AWAITING_SSL: "warn",
  CONNECTED: "info",
  READY_TO_PUBLISH: "ok",
  ACTIVE: "ok",
  SUSPENDED: "bad",
  EXPIRED: "bad",
  DISCONNECTED: "",
  ERROR: "bad",
};

export const GROUP_OPTIONS = [
  ["", "Toate"],
  ["to_contact", "Furnizori de contactat"],
  ["expiring", "Expiră în 30 de zile"],
  ["problems", "Probleme tehnice"],
  ["missing_docs", "Fără documente justificative"],
];

export const RENEWAL_LABELS = {
  eligible: "Eligibil pentru reînnoire",
  projected_eligible: "Eligibil estimat (dacă abonamentul continuă)",
  not_eligible: "Neeligibil pentru reînnoire",
  awaiting_payment: "În așteptarea plății",
  cancel_scheduled: "Neeligibil: abonament programat pentru anulare",
};
export const RENEWAL_TONES = { eligible: "ok", projected_eligible: "info", not_eligible: "bad", awaiting_payment: "warn", cancel_scheduled: "bad" };

export const DOCS_LABELS = { MISSING: "Lipsesc documentele", UPLOADED: "Încărcate, neverificate", VERIFIED: "Verificate", REJECTED: "Respinse" };
export const DOCS_TONES = { MISSING: "bad", UPLOADED: "warn", VERIFIED: "ok", REJECTED: "bad" };

export const PAYMENT_OPTIONS = [
  ["company_card", "Card firmă"],
  ["bank_transfer", "Transfer bancar"],
  ["other", "Altă modalitate"],
];

export const SIM_SCENARIOS = [
  ["success", "Domeniu nou (fără servicii DNS)"],
  ["existing_records", "Domeniu cu email (MX/TXT) existent"],
  ["existing_site", "Domeniu cu site existent (servicii neidentificate)"],
  ["dns_error", "Eroare la interogarea DNS"],
  ["dns_incomplete", "Configurare DNS incompletă"],
  ["verification_failed", "Verificarea proprietății eșuează"],
  ["ssl_unavailable", "Certificat SSL indisponibil"],
  ["api_error", "Eroare API (o dată)"],
];

export const DNS_CHECK_TONES = { clean: "ok", vercel_dns: "ok", services: "warn", unknown: "bad" };
export const DNS_MODE_LABELS = {
  vercel_nameservers: "Nameservere Vercel (domeniu nou)",
  external_records: "Furnizorul DNS actual (înregistrări A / CNAME)",
};

/** „Adaugă domeniu” -> { errors, body } (backendul verifică din nou eligibilitatea și limitele). */
export function newRequestPayload(form, vendor) {
  const errors = {};
  if (!vendor) errors.vendor = "Caută și alege furnizorul.";
  else if (!vendor.eligible) errors.vendor = "Furnizorul nu are un abonament Pro sau Business activ.";
  else if (vendor.available <= 0) errors.vendor = "Furnizorul nu mai are domenii disponibile în abonament.";
  if (!form.serviceId) errors.serviceId = "Alege magazinul pentru care se solicită domeniul.";
  const domain = String(form.preferredDomain || "").trim();
  if (domain && !/.ro.?$/i.test(domain.replace(/[/?#].*$/, ""))) errors.preferredDomain = "Domeniile incluse sunt .ro.";
  return {
    errors,
    body: { vendorId: vendor?.id || "", serviceId: form.serviceId || "", preferredDomain: domain || null, notes: String(form.notes || "").trim() || null },
  };
}

export const TECH_FIELD_LABELS = {
  issued: "Emis",
  pending: "În așteptare",
  ok: "Funcționează",
  error: "Eroare",
  redirecting: "Redirecționează spre domeniul principal",
  disabled: "Dezactivat",
};

const DATE = new Intl.DateTimeFormat("ro-RO", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Europe/Bucharest" });
const DATETIME = new Intl.DateTimeFormat("ro-RO", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Bucharest" });
export const formatDate = (v) => (v ? DATE.format(new Date(v)) : "—");
export const formatDateTime = (v) => (v ? DATETIME.format(new Date(v)) : "—");

export function formatAmount(cents, currency = "RON") {
  if (cents === null || cents === undefined) return "—";
  return `${(cents / 100).toLocaleString("ro-RO", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency === "EUR" ? "EUR" : "lei"}`;
}

/** { RON: 7250, EUR: 1200 } -> „72,50 lei + 12,00 EUR”; gol -> „0,00 lei”. */
export function formatAmounts(byCurrency) {
  const entries = Object.entries(byCurrency || {}).filter(([, v]) => v);
  if (!entries.length) return formatAmount(0);
  return entries.map(([currency, cents]) => formatAmount(cents, currency)).join(" + ");
}

export function daysLeftLabel(daysLeft) {
  if (daysLeft === null || daysLeft === undefined) return "";
  if (daysLeft <= 0) return "expirat";
  return daysLeft === 1 ? "mâine" : `în ${daysLeft} zile`;
}

export const todayYmd = (now = new Date()) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Bucharest", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
};

/** Perioadele rapide din „Evidență financiară”. */
export function periodPreset(key, now = new Date()) {
  const today = todayYmd(now);
  const [y, m] = today.split("-");
  if (key === "month") return { from: `${y}-${m}-01`, to: today };
  if (key === "year") return { from: `${y}-01-01`, to: today };
  if (key === "lastYear") return { from: `${Number(y) - 1}-01-01`, to: `${Number(y) - 1}-12-31` };
  return { from: "", to: "" };
}

/** Un an după data achiziției (RoTLD înregistrează pe 1 an), pentru precompletare. */
export function plusOneYear(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd || "")) return "";
  const [y, m, d] = ymd.split("-");
  return `${Number(y) + 1}-${m}-${m === "02" && d === "29" ? "28" : d}`;
}

export const newIdempotencyKey = () =>
  typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `k-${Date.now()}-${Math.random().toString(36).slice(2)}`;

/** Solicitarea „Am deja un domeniu”: domeniul e al furnizorului (fără achiziție, fără cost, orice extensie). */
export const isVendorOwnedRequest = (request) => request?.source === "vendor_existing";

export const emptyPurchaseForm = (request = null, now = new Date()) => {
  const today = todayYmd(now);
  const owned = isVendorOwnedRequest(request);
  return {
    ownedByVendor: owned,
    hostname: request?.configuredDomain || request?.preferredDomain || "",
    serviceId: request?.serviceId || "",
    registrantType: "COMPANY",
    registrantName: "",
    registrantTaxId: "",
    registrantVerified: false,
    purchasedAt: today,
    expiresAt: plusOneYear(today),
    wwwEnabled: true,
    // domeniu existent: implicit înregistrări la furnizorul DNS actual (email-ul și restul rămân neatinse)
    dnsMode: owned ? "external_records" : "vercel_nameservers",
    amount: owned ? "0" : "",
    currency: "RON",
    artfestCost: "",
    paidAt: today,
    invoiceNumber: "",
    invoiceDate: today,
    invoiceBeneficiary: "",
    paymentMethod: "company_card",
    costNotes: "",
    notes: "",
    idempotencyKey: newIdempotencyKey(),
  };
};

const AMOUNT = /^\d{1,7}([.,]\d{1,2})?$/;

/**
 * Formularul „Confirmă achiziționarea” -> { errors, body }. Validare doar pentru mesaje rapide;
 * backendul verifică din nou tot (format, unicitate, eligibilitate).
 */
export function purchasePayload(form, { requestId = null, vendorId = null } = {}) {
  const errors = {};
  const hostname = String(form.hostname || "").trim();
  if (!hostname) errors.hostname = "Introdu domeniul achiziționat.";
  else if (!form.ownedByVendor && !/\.ro\.?$/i.test(hostname.replace(/\/.*$/, ""))) errors.hostname = "Domeniile incluse sunt .ro.";
  if (String(form.registrantName || "").trim().length < 2) errors.registrantName = "Completează titularul dreptului de folosință.";
  if (!form.purchasedAt) errors.purchasedAt = "Completează data achiziționării.";
  if (!form.expiresAt) errors.expiresAt = "Completează data expirării.";
  else if (form.purchasedAt && form.expiresAt <= form.purchasedAt) errors.expiresAt = "Data expirării trebuie să fie după data achiziționării.";
  if (!form.ownedByVendor && !AMOUNT.test(String(form.amount || "").trim())) errors.amount = "Introdu costul (de exemplu 72,50).";
  if (form.artfestCost && !AMOUNT.test(String(form.artfestCost).trim())) errors.artfestCost = "Cost invalid.";
  if (!form.serviceId) errors.serviceId = "Alege magazinul asociat.";
  if (!form.registrantVerified) errors.registrantVerified = form.ownedByVendor ? "Confirmă că ai verificat titularul domeniului." : "Confirmă că ai verificat titularul la RoTLD.";

  const body = {
    ...(requestId ? { domainRequestId: requestId } : { vendorId }),
    serviceId: form.serviceId || null,
    hostname,
    wwwEnabled: form.wwwEnabled !== false,
    dnsMode: form.dnsMode,
    registrantType: form.registrantType,
    registrantName: String(form.registrantName || "").trim(),
    registrantTaxId: form.registrantType === "COMPANY" ? String(form.registrantTaxId || "").trim() || null : null,
    registrantVerified: form.registrantVerified === true,
    purchasedAt: form.purchasedAt,
    expiresAt: form.expiresAt,
    notes: form.notes || null,
    idempotencyKey: form.idempotencyKey,
    cost: {
      amount: String(form.amount || "").trim(),
      artfestCost: String(form.artfestCost || "").trim() || null,
      currency: form.currency,
      paidAt: form.paidAt || null,
      invoiceNumber: form.invoiceNumber || null,
      invoiceDate: form.invoiceDate || null,
      invoiceBeneficiary: form.invoiceBeneficiary || null,
      paymentMethod: form.paymentMethod || null,
      notes: form.costNotes || null,
      idempotencyKey: form.idempotencyKey,
    },
  };
  return { errors, body };
}

export function renewalPayload(form) {
  const errors = {};
  if (!AMOUNT.test(String(form.amount || "").trim())) errors.amount = "Introdu costul reînnoirii.";
  if (!form.newExpiresAt) errors.newExpiresAt = "Completează noua dată de expirare.";
  return {
    errors,
    body: {
      amount: String(form.amount || "").trim(),
      artfestCost: String(form.artfestCost || "").trim() || null,
      currency: form.currency || "RON",
      paidAt: form.paidAt || null,
      invoiceNumber: form.invoiceNumber || null,
      invoiceDate: form.invoiceDate || null,
      invoiceBeneficiary: form.invoiceBeneficiary || null,
      paymentMethod: form.paymentMethod || null,
      notes: form.notes || null,
      newExpiresAt: form.newExpiresAt,
      idempotencyKey: form.idempotencyKey,
    },
  };
}

export const errorText = (e, fallback = "Operațiunea nu a reușit.") => e?.data?.message || e?.message || fallback;

export function buildQuery(params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== "" && v !== null && v !== undefined) q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
}
