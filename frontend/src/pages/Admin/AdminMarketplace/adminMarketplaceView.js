// src/pages/Admin/AdminMarketplace/adminMarketplaceView.js
//
// Logica de afișare (pură, testată) pentru Admin „Marketplace și magazine”.
// Sursa de adevăr rămâne backendul (services/marketplace/marketplaceEligibility.js).

export const STATUS_LABELS = Object.freeze({
  ELIGIBLE: "Eligibil marketplace",
  INDEPENDENT_ONLY: "Exclusiv independent",
  PENDING_REVIEW: "În evaluare",
});

export const STATUS_TONES = Object.freeze({ ELIGIBLE: "ok", INDEPENDENT_ONLY: "warn", PENDING_REVIEW: "info" });

export const STATUS_HELP = Object.freeze({
  ELIGIBLE: "Magazinul și produsele lui apar în Artfest Marketplace (căutare, categorii, recomandări, feeduri, checkout).",
  INDEPENDENT_ONLY:
    "Magazinul NU apare în marketplace și nu poate fi cumpărat prin checkoutul marketplace. Rămâne în panoul vânzătorului și, ulterior, pe magazinul lui independent.",
  PENDING_REVIEW: "Ascuns din marketplace până la decizia Admin.",
});

export const DOMAIN_LABELS = Object.freeze({ HANDMADE_EVENTS: "Handmade și evenimente", OTHER: "Alt domeniu de activitate" });

export const DECLARED_LABELS = Object.freeze({ handmade_events: "Handmade și evenimente", other: "Alt domeniu" });

export const SERVICE_STATUS_LABELS = Object.freeze({ DRAFT: "Ciornă", ACTIVE: "Activ", INACTIVE: "Pe pauză" });

export const ACTION_LABELS = Object.freeze({
  store_status_change: "Eligibilitate magazin schimbată",
  store_activity_domain_change: "Domeniul de activitate al magazinului schimbat",
  vendor_activity_domain_change: "Domeniu de activitate schimbat",
  store_review_requested: "Cerere de evaluare (furnizor)",
  store_products_marketplace_recheck: "Produse trimise la re-verificare marketplace",
});

export const REASON_MIN = 10;

const DATETIME = new Intl.DateTimeFormat("ro-RO", { dateStyle: "medium", timeStyle: "short" });
export const formatDateTime = (v) => (v ? DATETIME.format(new Date(v)) : "—");

export const errorText = (e, fallback = "Operațiunea nu a reușit.") => e?.data?.message || e?.message || fallback;

export function buildQuery(params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) if (v !== "" && v !== null && v !== undefined) q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
}

export const valueLabel = (value) => (value === "INHERIT" ? "Ca al contului" : STATUS_LABELS[value] || DOMAIN_LABELS[value] || value || "—");

export function subscriptionLabel(sub) {
  if (!sub) return "Basic (fără abonament plătit)";
  const name = sub.planName || (sub.planCode ? sub.planCode.charAt(0).toUpperCase() + sub.planCode.slice(1) : "Plan");
  return sub.status === "canceled_at_period_end" ? `${name} (se oprește la final de perioadă)` : name;
}

export function publicationLabel(store) {
  if (!store) return "Fără magazin independent";
  return store.status === "PUBLISHED" ? "Magazin independent publicat" : "Magazin independent nepublicat";
}

/** Validare locală (backendul validează din nou). */
export function validateStatusChange({ current, next, reason }) {
  const errors = {};
  if (!STATUS_LABELS[next]) errors.status = "Alege un status.";
  else if (next === current) errors.status = "Magazinul are deja acest status.";
  if (String(reason || "").replace(/\s+/g, " ").trim().length < REASON_MIN) errors.reason = `Scrie motivul (minimum ${REASON_MIN} caractere).`;
  return errors;
}

/** Ce se întâmplă la confirmare - afișat înainte de salvare. */
export function changeConsequences(current, next) {
  if (!next || next === current) return [];
  const out = [];
  if (next === "ELIGIBLE") {
    out.push("Magazinul intră în marketplace.");
    out.push("Produsele analizate după regulile magazinului independent (sau create cât magazinul nu era eligibil) revin în verificare după regulile marketplace și nu sunt vizibile până la aprobare.");
  } else {
    out.push("Magazinul și produsele lui dispar imediat din marketplace (căutare, recomandări, feeduri, colecții publice, checkout).");
    out.push("Comenzile deja plasate, facturile, decontările și recenziile existente nu se modifică.");
  }
  out.push("Schimbarea se salvează în istoric, cu motivul și administratorul.");
  return out;
}

/** Gruparea pe furnizor (pentru eticheta „magazine mixte”). */
export function mixedVendorIds(items = []) {
  const byVendor = new Map();
  for (const it of items) {
    const set = byVendor.get(it.vendor?.id) || new Set();
    set.add(it.marketplaceStatus === "ELIGIBLE" ? "in" : "out");
    byVendor.set(it.vendor?.id, set);
  }
  return new Set([...byVendor].filter(([, set]) => set.size > 1).map(([id]) => id));
}
