// src/pages/Admin/AdminDesktop/tabs/adminFairCatalog.js
//
// Funcții pure pentru Admin -> Catalog public / Rezervări online (testate separat).

export const CATALOG_API = "/api/admin/fair-catalog";

export const RES_STATUS_LABEL = {
  PENDING: "Nouă / în așteptare",
  CONFIRMED: "Confirmată",
  READY_FOR_PICKUP: "Pregătită de ridicare",
  COMPLETED: "Finalizată",
  CANCELED: "Anulată",
  REJECTED: "Respinsă",
  EXPIRED: "Expirată",
};

export const PAYMENT_STATUS_LABEL = {
  UNPAID: "Neachitată",
  PAID_CASH: "Achitată numerar",
  PAID_CARD: "Achitată card",
  ONLINE_PENDING: "Plată online în curs",
  PAID_ONLINE: "Achitată online",
  PAYMENT_FAILED: "Plată eșuată",
  REFUNDED: "Rambursată",
  PARTIALLY_REFUNDED: "Rambursată parțial",
};

export const PAYMENT_METHOD_LABEL = {
  CASH_ON_PICKUP: "Numerar la ridicare",
  CARD_ON_PICKUP: "Card la ridicare",
  ONLINE_CARD: "Card online",
};

export const RES_FILTERS = [
  { id: "all", label: "Toate" },
  { id: "new", label: "Noi", count: "NEW" },
  { id: "pending", label: "În așteptare", count: "PENDING" },
  { id: "confirmed", label: "Confirmate", count: "CONFIRMED" },
  { id: "ready", label: "Pregătite", count: "READY_FOR_PICKUP" },
  { id: "completed", label: "Finalizate", count: "COMPLETED" },
  { id: "canceled", label: "Anulate", count: "CANCELED" },
  { id: "rejected", label: "Respinse", count: "REJECTED" },
  { id: "expired", label: "Expirate", count: "EXPIRED" },
];

// starea fizică la căsuță (derivată din inventar + regulile POS)
export const AVAILABILITY_FILTERS = [
  { id: "all", label: "Toate" },
  { id: "available", label: "Disponibile" },
  { id: "not_at_booth", label: "Nu mai sunt la căsuță" },
  { id: "sold_out", label: "Vândute integral" },
  { id: "returned", label: "Returnate" },
  { id: "withdrawn", label: "Retrase" },
  { id: "in_custody", label: "Retrase, încă în custodie" },
  { id: "not_received", label: "Nerecepționate" },
];

// vizibilitate / prezentare în catalog
export const ITEM_FILTERS = [
  { id: "visible", label: "Vizibile public" },
  { id: "hidden", label: "Ascunse manual" },
  { id: "missing_photo", label: "Fără fotografie" },
  { id: "uncategorized", label: "Fără categorie" },
  { id: "suggestions", label: "Cu sugestii" },
  { id: "no_recipient", label: "Fără destinatar" },
  { id: "ai_pending", label: "Sugestii AI de verificat" },
  { id: "ai_needed", label: "Neanalizate / modificate" },
  { id: "possible_packaging", label: "Posibile ambalaje" },
  { id: "featured", label: "Recomandate" },
  { id: "excluded", label: "Nepublice (orice motiv)" },
];

export function lei(cents) {
  if (cents === null || cents === undefined) return "—";
  const v = Number(cents) / 100;
  return `${v.toLocaleString("ro-RO", { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 })} lei`;
}

/** Bani din text („12,50” / „12.5” / „12”) -> bani întregi; null dacă e invalid. */
export function parseLeiToCents(text) {
  const s = String(text ?? "").trim().replace(/\s/g, "").replace(",", ".");
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(s)) return null;
  return Math.round(Number(s) * 100);
}

export function percentToBps(text) {
  const s = String(text ?? "").trim().replace(",", ".");
  if (!/^\d{1,2}(\.\d{1,2})?$/.test(s)) return null;
  const bps = Math.round(Number(s) * 100);
  return bps >= 100 && bps <= 9000 ? bps : null;
}

export function dateTimeRo(value) {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return new Intl.DateTimeFormat("ro-RO", { timeZone: "Europe/Bucharest", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(d);
}

export function dateRo(iso) {
  if (!iso) return "—";
  const [y, m, d] = String(iso).slice(0, 10).split("-");
  return d && m && y ? `${d}.${m}.${y}` : "—";
}

/** Valoarea pentru <input type="datetime-local"> în ora României. */
export function toLocalInput(value) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Bucharest", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(d)
      .map((p) => [p.type, p.value])
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

/** Inversul: „2026-12-20T18:00” interpretat în ora României -> ISO UTC. */
export function fromLocalInput(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(text || ""));
  if (!m) return null;
  const [, y, mo, d, h, mi] = m.map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  // diferența de fus la acel moment (EET/EEST)
  const asLocal = toLocalInput(new Date(guess));
  const [, ly, lmo, ld, lh, lmi] = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(asLocal).map(Number);
  const offset = Date.UTC(ly, lmo - 1, ld, lh, lmi) - guess;
  return new Date(guess - offset).toISOString();
}

/** Număr pentru link-ul WhatsApp (fără „+”). */
export function whatsappLink(phoneE164, text = "") {
  const digits = String(phoneE164 || "").replace(/\D/g, "");
  if (!digits) return null;
  return `https://wa.me/${digits}${text ? `?text=${encodeURIComponent(text)}` : ""}`;
}

/** Mesaj scurt pentru client (fără date despre alți clienți). */
export function customerMessage(r, kind) {
  const ref = r?.reference || "";
  const total = lei(r?.totals?.totalCents);
  if (kind === "confirmed") {
    return `Bună ziua! Rezervarea Artfest ${ref} este confirmată (total ${total}). Vă așteptăm la căsuța Artfest nr. 36, Piața Daciei, Buzău${r?.pickupDeadlineAt ? `, până la ${dateTimeRo(r.pickupDeadlineAt)}` : ""}.`;
  }
  if (kind === "changed") return `Bună ziua! Rezervarea Artfest ${ref} a fost actualizată: total nou ${total}. Vă rugăm să ne confirmați dacă sunteți de acord.`;
  if (kind === "ready") return `Bună ziua! Cadourile din rezervarea Artfest ${ref} sunt pregătite. Vă așteptăm la căsuța Artfest nr. 36, Piața Daciei, Buzău.`;
  return `Bună ziua! Vă contactăm de la Artfest în legătură cu rezervarea ${ref}.`;
}

export const ACTIONS_BY_STATUS = {
  PENDING: ["confirm", "edit", "reject", "cancel"],
  CONFIRMED: ["ready", "checkout", "deadline", "edit", "cancel"],
  READY_FOR_PICKUP: ["checkout", "deadline", "edit", "cancel"],
  COMPLETED: [],
  CANCELED: [],
  REJECTED: [],
  EXPIRED: [],
};

/** Istoricul rezervării: tipul evenimentului în limbaj clar (+ motivul, unde există). */
export const RES_EVENT_LABEL = {
  SUBMITTED: "Solicitare primită",
  CONFIRMED: "Confirmată",
  REJECTED: "Respinsă",
  CANCELED: "Anulată",
  READY_FOR_PICKUP: "Pregătită de ridicare",
  EXPIRED: "Expirată",
  COMPLETED: "Finalizată la casă",
  RECONCILED: "Reconciliată cu vânzarea POS",
  DEADLINE_CHANGED: "Termen schimbat",
  UPDATED: "Modificată",
  CUSTOMER_NOTIFIED: "Client anunțat",
  RELEASED_AT_POS: "Produs eliberat la casă",
};

export function resEventText(e) {
  const label = RES_EVENT_LABEL[e?.type] || e?.type || "";
  const d = e?.data || {};
  if (e?.type === "RELEASED_AT_POS") {
    return `${label}: „${d.title || "produs"}” (${d.quantity || "?"} buc.)${d.reason ? ` - motiv: ${d.reason}` : ""}${d.canceled ? " - rezervarea a fost anulată" : ""}`;
  }
  if (e?.type === "DEADLINE_CHANGED" && d.reactivated) return `${label} (rezervare reactivată)`;
  if ((e?.type === "CANCELED" || e?.type === "REJECTED") && d.reason) return `${label} - motiv: ${d.reason}`;
  return label;
}

export function errorText(err, fallback = "A apărut o eroare.") {
  const d = err?.data || {};
  if (d.fields && typeof d.fields === "object") {
    const first = Object.values(d.fields).find(Boolean);
    if (first) return `${d.message || fallback} ${first}`;
  }
  return d.message || err?.message || fallback;
}

/* ===================== sugestii AI (clasificare în loturi mici, din interfață) ===================== */

export function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

const AI_REASON = {
  disabled: "Clasificarea AI este oprită din Admin.",
  kill_switch: "Clasificarea AI este oprită de urgență pe server (AI_FAIR_CATALOG_ENABLED=0).",
  switch_migration_pending: "Comutatorul AI necesită migrația 20261214120000_artfest_fair_catalog_ai_switch (neaplicată).",
  no_api_key: "Lipsește cheia OpenAI pe server.",
  migration_pending: "Migrarea bazei de date pentru sugestiile AI nu este aplicată.",
  global_daily_limit: "S-a atins plafonul zilnic de analize AI.",
  vendor_daily_limit: "S-a atins plafonul zilnic de analize AI.",
  monthly_budget: "S-a atins bugetul lunar pentru AI.",
  in_progress: "Analizele AI sunt ocupate; reîncearcă imediat.",
};

// tonul etichetei de disponibilitate în tabel
export function availabilityTone(a) {
  if (a === "available") return "on";
  if (a === "not_received") return "muted";
  return "off";
}

export function aiReasonText(reason) {
  return AI_REASON[reason] || (reason ? `Indisponibil (${reason}).` : "");
}

export function usd(value) {
  const n = Number(value) || 0;
  return `$${n < 0.01 && n > 0 ? n.toFixed(4) : n.toFixed(2)}`;
}

/** Sumarul rezultatelor unui lot / al întregii rulări. */
export function tallyAi(results, into = { done: 0, cached: 0, skipped: 0, failed: 0, limit: 0 }) {
  const t = { ...into };
  for (const r of results || []) if (t[r.status] !== undefined) t[r.status] += 1;
  return t;
}

export const AI_CONFIDENCE_LABEL = { high: "sigur", medium: "probabil", low: "posibil" };
