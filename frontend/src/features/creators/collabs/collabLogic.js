// src/features/creators/collabs/collabLogic.js
//
// Artfest Creators 2a - logica comună (pură, testabilă) a colaborărilor în schimbul produselor:
// rute, statusuri, ce urmează, validarea formularului (serverul validează oricum).

export const VENDOR_COLLAB_API = "/api/vendor/creator-collaborations";
export const CREATOR_COLLAB_API = "/api/creator/collaborations";
export const ADMIN_COLLAB_API = "/api/admin/creators/collaborations";

export const COLLAB_PATHS = Object.freeze({
  vendorList: "/vendor/influenceri/colaborari",
  vendor: (id) => `/vendor/influenceri/colaborari/${encodeURIComponent(id)}`,
  propose: (slug) => `/vendor/influenceri/${encodeURIComponent(slug)}/colaborare`,
  influencerList: "/influencer/creatori/colaborari",
  influencer: (id) => `/influencer/creatori/colaborari/${encodeURIComponent(id)}`,
});

export const COLLAB_STATUS = Object.freeze({
  PENDING: { label: "Cerere trimisă", tone: "warning" },
  ACCEPTED: { label: "Acceptată", tone: "info" },
  REJECTED: { label: "Refuzată", tone: "muted" },
  IN_PROGRESS: { label: "În desfășurare", tone: "info" },
  CONTENT_SUBMITTED: { label: "Promovare trimisă", tone: "warning" },
  COMPLETED: { label: "Finalizată", tone: "success" },
  CANCELED: { label: "Anulată", tone: "muted" },
});

export const statusView = (status) => COLLAB_STATUS[status] || { label: status || "", tone: "muted" };

// filtrele listei (valori acceptate de server)
export const COLLAB_FILTERS = Object.freeze([
  { value: "", label: "Toate" },
  { value: "open", label: "Active" },
  { value: "PENDING", label: "Cereri noi" },
  { value: "CONTENT_SUBMITTED", label: "De verificat" },
  { value: "COMPLETED", label: "Finalizate" },
  { value: "closed", label: "Închise" },
]);

/** Ce urmează, din perspectiva celui care privește (VENDOR | INFLUENCER). */
export function nextStepText(collab, role) {
  if (!collab) return "";
  const s = collab.status;
  const mine = role === "VENDOR";
  if (collab.awaitingMe && ["PENDING", "ACCEPTED", "IN_PROGRESS", "CONTENT_SUBMITTED"].includes(s)) {
    return mine ? "Influencerul ți-a trimis o întrebare. Răspunde în secțiunea Clarificări." : "Vânzătorul ți-a răspuns. Citește mesajul din Clarificări.";
  }
  switch (s) {
    case "PENDING":
      return mine ? "Așteaptă răspunsul influencerului." : "Acceptă, refuză sau cere clarificări înainte să decizi.";
    case "ACCEPTED":
      return mine ? "Trimite produsele și marchează-le ca trimise. Transportul este suportat de tine." : "Așteaptă produsele. După publicare, adaugă linkul promovării.";
    case "IN_PROGRESS":
      return mine ? "Influencerul pregătește promovarea." : "După publicare, adaugă linkul promovării.";
    case "CONTENT_SUBMITTED":
      return mine ? "Verifică promovarea, apoi confirmă finalizarea sau cere completări." : "Vânzătorul verifică promovarea.";
    case "COMPLETED":
      return "Colaborarea s-a încheiat.";
    case "REJECTED":
      return mine ? "Influencerul a refuzat cererea." : "Ai refuzat această cerere.";
    case "CANCELED":
      return "Colaborarea a fost anulată.";
    default:
      return "";
  }
}

/** Cheie de idempotență per formular deschis (același formular retrimis => aceeași cerere). */
export function newRequestKey() {
  const rnd = globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `collab-${rnd}`.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
}

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export function publishDateBounds(limits = {}, now = new Date()) {
  const min = new Date(now);
  min.setDate(min.getDate() + (limits.publishMinDays ?? 1));
  const max = new Date(now);
  max.setDate(max.getDate() + (limits.publishMaxDays ?? 180));
  return { min: ymd(min), max: ymd(max) };
}

/** Validare locală (aceleași reguli ca serverul), pentru mesaje lângă câmpuri. */
export function validateProposal(form, limits = {}, now = new Date()) {
  const errors = {};
  const n = form.productIds?.length || 0;
  if (n < (limits.productsMin ?? 1)) errors.productIds = "Alege cel puțin un produs.";
  else if (n > (limits.productsMax ?? 10)) errors.productIds = `Poți propune cel mult ${limits.productsMax ?? 10} produse.`;
  if (!form.formats?.length) errors.formats = "Alege cel puțin un tip de promovare.";
  if (form.formats?.includes("OTHER") && !String(form.otherFormat || "").trim()) errors.otherFormat = "Descrie formatul dorit.";
  const brief = String(form.brief || "").trim();
  if (brief.length < (limits.briefMin ?? 30)) errors.brief = `Descrie colaborarea și așteptările tale (minimum ${limits.briefMin ?? 30} de caractere).`;
  else if (brief.length > (limits.briefMax ?? 3000)) errors.brief = `Cel mult ${limits.briefMax ?? 3000} de caractere.`;
  if (String(form.notes || "").length > (limits.notesMax ?? 1000)) errors.notes = `Cel mult ${limits.notesMax ?? 1000} de caractere.`;
  const { min, max } = publishDateBounds(limits, now);
  if (!form.publishBy) errors.publishBy = "Alege termenul orientativ de publicare.";
  else if (form.publishBy < min) errors.publishBy = "Termenul trebuie să fie în viitor.";
  else if (form.publishBy > max) errors.publishBy = `Termenul poate fi cel mult peste ${limits.publishMaxDays ?? 180} de zile.`;
  return errors;
}

export function validateProof(form) {
  const errors = {};
  const url = String(form.contentUrl || "").trim();
  if (!url) errors.contentUrl = "Adaugă linkul către promovarea publicată.";
  else if (!/^https:\/\/[^\s]+\.[^\s]+/.test(url)) errors.contentUrl = "Folosește un link complet, care începe cu https://.";
  if (!form.contentPlatform) errors.contentPlatform = "Alege platforma.";
  return errors;
}

/* ---------- probleme raportate Adminului (aceleași categorii ca pe server) ---------- */

export const ISSUE_CATEGORIES = [
  { value: "PRODUCTS_NOT_SENT", label: "Produsele nu au fost trimise", roles: ["INFLUENCER"] },
  { value: "CONTENT_NOT_PUBLISHED", label: "Promovarea nu a fost publicată", roles: ["VENDOR"] },
  { value: "CONTENT_NOT_AS_AGREED", label: "Promovarea nu respectă ce s-a convenit", roles: ["VENDOR"] },
  { value: "NO_RESPONSE", label: "Cealaltă parte nu mai răspunde", roles: ["VENDOR", "INFLUENCER"] },
  { value: "INAPPROPRIATE_BEHAVIOR", label: "Comportament nepotrivit", roles: ["VENDOR", "INFLUENCER"] },
  { value: "OTHER", label: "Altă problemă", roles: ["VENDOR", "INFLUENCER"] },
];

export const ISSUE_LIMITS = { descriptionMin: 20, descriptionMax: 2000 };

export const issueCategoriesFor = (role) => ISSUE_CATEGORIES.filter((c) => c.roles.includes(role));

export function validateIssue(form, role) {
  const errors = {};
  if (!issueCategoriesFor(role).some((c) => c.value === form.category)) errors.category = "Alege tipul problemei.";
  const d = String(form.description || "").trim();
  if (d.length < ISSUE_LIMITS.descriptionMin) errors.description = `Descrie problema (minimum ${ISSUE_LIMITS.descriptionMin} de caractere).`;
  else if (d.length > ISSUE_LIMITS.descriptionMax) errors.description = `Cel mult ${ISSUE_LIMITS.descriptionMax} de caractere.`;
  return errors;
}

export const REPORT_BLOCKED_TEXT = {
  open_issue: "Ai deja o problemă în analiză la echipa Artfest pentru această colaborare.",
  limit: "Ai atins numărul maxim de rapoarte pentru această colaborare.",
  window_closed: "Problemele se pot raporta până la 30 de zile după închiderea colaborării.",
};

export function formatDay(value) {
  if (!value) return "";
  const d = new Date(String(value).length === 10 ? `${value}T12:00:00` : value);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("ro-RO", { day: "numeric", month: "long", year: "numeric" });
}

export function formatDateTime(value) {
  if (!value) return "";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString("ro-RO", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function listQuery({ status = "", page = 1, pageSize = 10, issues = "" } = {}) {
  const q = new URLSearchParams();
  if (status) q.set("status", status);
  if (issues) q.set("issues", issues);
  if (page > 1) q.set("page", String(page));
  q.set("pageSize", String(pageSize));
  return q.toString();
}
