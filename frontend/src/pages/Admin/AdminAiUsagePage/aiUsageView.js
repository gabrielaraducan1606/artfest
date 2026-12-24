// src/pages/Admin/AdminAiUsagePage/aiUsageView.js
//
// Funcții pure pentru Admin „Consum AI” (formatare, etichete, starea protecțiilor,
// diferențele de configurare). Fără React, fără API - testate în aiUsageView.test.js.

export const ESTIMATE_NOTE =
  "Toate costurile sunt estimate din tokenii raportați de OpenAI și din prețurile de listă. Nu sunt facturi confirmate de OpenAI.";

export const CATEGORY_LABELS = {
  assistant_info: "Asistent AI gratuit",
  vendor_action: "Acțiuni ale furnizorilor",
  buyer_action: "Cumpărători și vizitatori",
  influencer_action: "Influenceri",
  platform_internal: "Moderare și operațiuni interne",
};

export const ROLE_LABELS = {
  VENDOR: "Furnizor",
  USER: "Cumpărător",
  ADMIN: "Admin",
  INFLUENCER: "Influencer",
  GUEST: "Vizitator / sistem",
};

export const LIMIT_LABELS = {
  ai_assistant_10min: "Asistent: limită la 10 minute",
  ai_assistant_day: "Asistent: limită zilnică",
  ai_search_10min: "Căutări AI: limită la 10 minute",
  ai_search_day: "Căutări AI: limită zilnică",
};

export const LIMIT_MODE_LABELS = {
  observe: "Doar observare (nu blochează)",
  enforce: "Blocare activă",
  off: "Oprite",
};

export const GUARD_LABELS = {
  "vendor_platform:generation": "Cerere de generare în asistentul gratuit al furnizorului",
  "vendor_platform:analysis": "Cerere de analiză în asistentul gratuit al furnizorului",
  "copilot:generation": "Cerere de generare în asistent (copilot)",
  "copilot:analysis": "Cerere de analiză în asistent (copilot)",
};

export const PLAN_LABELS = { basic: "Basic", pro: "Pro", business: "Business" };

/* portofelul de credite (backend/src/services/ai/aiCreditWallet.js) */
export const CREDIT_KIND_LABELS = {
  deficit: "Deficit (credite folosite peste sold)",
  deficit_waived: "Peste plafonul de deficit (iertat)",
  compensation: "Compensare din pachet cumpărat",
  purchase: "Pachet cumpărat",
  bonus: "Credite bonus (Admin)",
  debit: "Consum din sold",
  monthly_grant: "Alocare lunară",
  monthly_topup: "Diferență după upgrade / mărirea alocării",
  monthly_carry: "Credite lunare reportate (operațiune în curs)",
  monthly_expired: "Credite lunare expirate",
  admin_adjust: "Ajustare Admin",
};

/* pachetele de credite (Admin) - prețul se editează în lei, se trimite în bani */
function priceText(cents) {
  const c = Math.trunc(Number(cents) || 0);
  return (c % 100 ? (c / 100).toFixed(2) : String(c / 100)).replace(".", ",");
}

export function packToForm(p = {}) {
  return {
    name: p.name || "",
    credits: p.credits === undefined ? "" : String(p.credits),
    price: p.priceCents === undefined ? "" : priceText(p.priceCents),
    sortOrder: String(p.sortOrder ?? 0),
    isActive: Boolean(p.isActive),
  };
}

export function formToPack(f) {
  const price = Number(String(f.price ?? "").replace(",", "."));
  return {
    name: String(f.name || "").trim(),
    credits: Number(f.credits),
    priceCents: Math.round(price * 100),
    sortOrder: Number(f.sortOrder || 0),
    isActive: Boolean(f.isActive),
  };
}

export function packFormErrors(f) {
  const p = formToPack(f);
  const errors = [];
  if (p.name.length < 2 || p.name.length > 80) errors.push("name");
  if (!Number.isInteger(p.credits) || p.credits < 1 || p.credits > 100000) errors.push("credits");
  if (String(f.price ?? "").trim() === "" || !Number.isFinite(p.priceCents) || p.priceCents < 0) errors.push("price");
  if (!Number.isInteger(p.sortOrder) || Math.abs(p.sortOrder) > 1000) errors.push("sortOrder");
  return errors;
}

export const WALLET_LIMIT_FIELDS = [
  // operațiunile noi nu mai pot depăși soldul (toleranță eliminată); plafonul limitează doar finalizarea celor vechi
  { key: "maxDeficitCredits", label: "Plafon deficit (doar operațiuni pornite înainte de eliminarea toleranței)", suffix: "credite" },
  { key: "maxConcurrentOperations", label: "Operațiuni AI simultane per furnizor", suffix: "" },
  { key: "reservationMinutes", label: "Durata maximă a unei operațiuni (rezervare)", suffix: "minute" },
];

export function creditKindLabel(kind) {
  return CREDIT_KIND_LABELS[kind] || kind || "-";
}

/** Rezumatul secțiunii „Credite”. */
export function creditsSummary(data) {
  if (!data) return null;
  if (!data.available) {
    return {
      tone: "warning",
      text:
        data.reason === "table_missing"
          ? "Portofelul de credite nu există încă în baza de date (migrația portofelului neaplicată). Nu există deficite."
          : "Datele portofelului nu sunt disponibile momentan.",
    };
  }
  const t = data.deficits?.totals || { vendors: 0, credits: 0 };
  return {
    tone: t.credits > 0 ? "warning" : "good",
    text:
      t.credits > 0
        ? `${t.vendors === 1 ? "1 furnizor are" : `${formatInt(t.vendors)} furnizori au`} în total ${t.credits === 1 ? "1 credit" : `${formatInt(t.credits)} credite`} în deficit.`
        : "Niciun furnizor nu are deficit de credite.",
  };
}

export const PERIOD_PRESETS = [
  { id: "today", label: "Azi" },
  { id: "7", label: "7 zile" },
  { id: "30", label: "30 de zile" },
  { id: "month", label: "Luna curentă" },
  { id: "90", label: "90 de zile" },
  { id: "custom", label: "Interval" },
];

const intFmt = new Intl.NumberFormat("ro-RO");

export function formatInt(value) {
  return intFmt.format(Math.round(Number(value) || 0));
}

/** Cost USD estimat: sub 1 cent afișăm 4 zecimale, altfel 2. */
export function formatUsd(value) {
  const n = Number(value) || 0;
  const digits = n > 0 && n < 0.01 ? 4 : 2;
  return `≈ ${n.toLocaleString("ro-RO", { minimumFractionDigits: digits, maximumFractionDigits: digits })} $`;
}

/** Tokeni: 1.234 / 12,3 mii / 4,5 mil. */
export function formatTokens(value) {
  const n = Number(value) || 0;
  if (n >= 1e6) return `${(n / 1e6).toLocaleString("ro-RO", { maximumFractionDigits: 1 })} mil.`;
  if (n >= 1e4) return `${(n / 1e3).toLocaleString("ro-RO", { maximumFractionDigits: 1 })} mii`;
  return formatInt(n);
}

export function formatDay(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ""))) return String(day || "");
  const [, m, d] = day.split("-");
  return `${d}.${m}`;
}

export function formatDateTime(iso) {
  if (!iso) return "-";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "-" : d.toLocaleString("ro-RO");
}

/** Lățimea barei (procente), minim vizibil pentru valori > 0. */
export function barPercent(value, max) {
  const v = Number(value) || 0;
  const m = Number(max) || 0;
  if (v <= 0 || m <= 0) return 0;
  return Math.max(2, Math.round((v / m) * 100));
}

function bucharestToday(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Bucharest", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** Parametrii raportului din filtrele paginii. */
export function buildReportQuery({ period = "30", from = "", to = "", category = "", role = "", feature = "" }, now = new Date()) {
  const params = new URLSearchParams();
  const today = bucharestToday(now);
  if (period === "today") {
    params.set("from", today);
    params.set("to", today);
  } else if (period === "month") {
    params.set("from", `${today.slice(0, 8)}01`);
    params.set("to", today);
  } else if (period === "custom" && from && to) {
    params.set("from", from);
    params.set("to", to);
  } else {
    params.set("days", ["7", "30", "90"].includes(period) ? period : "30");
  }
  if (category) params.set("category", category);
  if (role) params.set("role", role);
  if (feature) params.set("feature", feature);
  return params.toString();
}

export function limitLabel(hit) {
  return LIMIT_LABELS[hit?.name] || hit?.name || "-";
}

export function guardLabel(hit) {
  const key = `${hit?.name}:${hit?.mode}`;
  return GUARD_LABELS[key] || key;
}

/**
 * Lista „Statusul protecțiilor și monitorizării”: { label, value, tone } (tone: good | warning | neutral).
 * Fiecare rând are text, nu doar culoare.
 */
export function statusItems(status, report = null) {
  if (!status) return [];
  const persistence = status.persistence || {};
  const items = [];

  const persistent = persistence.enabled && persistence.available === true;
  items.push({
    label: "Salvarea statisticilor",
    value: persistent
      ? `Persistentă (ultima scriere: ${formatDateTime(persistence.lastFlushAt)})`
      : persistence.lastError === "table_missing" || report?.dbError === "table_missing"
        ? "Doar în memorie: se pierde la restart până la aplicarea migrației"
        : persistence.enabled
          ? "Pornită, încă nicio scriere (fără activitate AI de la pornire)"
          : "Doar în memorie (AI_USAGE_MONITOR)",
    tone: persistent ? "good" : "warning",
  });
  if (persistence.lastError && persistence.lastError !== "table_missing") {
    items.push({ label: "Ultima eroare de scriere", value: persistence.lastError, tone: "warning" });
  }
  if (Number(persistence.droppedEvents) > 0) {
    items.push({ label: "Evenimente nesalvate", value: formatInt(persistence.droppedEvents), tone: "warning" });
  }

  const mode = status.limits?.mode;
  items.push({
    label: "Limite anti-abuz",
    value: LIMIT_MODE_LABELS[mode] || mode || "-",
    tone: mode === "enforce" ? "good" : mode === "off" ? "warning" : "neutral",
  });
  items.push({
    label: "Debitarea creditelor",
    value: status.creditsDebiting ? "Activă" : "Neactivată (creditele doar se calculează)",
    tone: "neutral",
  });
  items.push({
    label: "Confirmarea costului în asistent",
    value: status.creditConfirmation ? "Pornită" : "Oprită (se pornește la lansarea creditelor)",
    tone: "neutral",
  });
  items.push({
    label: "Configurare din Admin",
    value:
      status.settings?.available === true
        ? `Activă (revizia ${status.settings.revision || 0})`
        : "Valori implicite (tabelul de configurare lipsește)",
    tone: status.settings?.available === true ? "good" : "warning",
  });
  const disabled = (status.features || []).filter((f) => f.toggleable && !f.enabled);
  items.push({
    label: "Funcționalități AI oprite",
    value: disabled.length ? disabled.map((f) => f.label).join(", ") : "Niciuna",
    tone: disabled.length ? "warning" : "good",
  });
  items.push({
    label: "Apeluri AI în desfășurare",
    value: `${formatInt(status.inFlight?.current)} acum, maximum ${formatInt(status.inFlight?.peak)} de la pornire`,
    tone: "neutral",
  });
  if (Number(status.unattributed) > 0) {
    items.push({ label: "Apeluri neatribuite", value: formatInt(status.unattributed), tone: "warning" });
  }
  const alerts = status.costAlerts?.active || [];
  items.push({
    label: "Alerte de cost",
    value: alerts.length
      ? alerts.map((a) => `${a.type === "daily" ? "azi" : "luna"}: ${formatUsd(a.actualUsd)} peste ${formatUsd(a.thresholdUsd)}`).join("; ")
      : "Sub praguri",
    tone: alerts.length ? "warning" : "good",
  });
  return items;
}

/** Apelurile recente eșuate (din memoria serverului). */
export function recentFailures(status, limit = 20) {
  return (status?.recent || []).filter((e) => !e.ok).slice(0, limit);
}

/* ---------------- configurare ---------------- */

/** Formularul pornește din configurarea efectivă (copie). */
export function settingsToForm(settings) {
  return JSON.parse(JSON.stringify(settings || {}));
}

function diffObject(form, current, out, path = []) {
  for (const [key, value] of Object.entries(form || {})) {
    const cur = current?.[key];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const sub = {};
      diffObject(value, cur, sub, [...path, key]);
      if (Object.keys(sub).length) out[key] = sub;
    } else if (value !== cur) {
      out[key] = value;
    }
  }
  return out;
}

/** Doar valorile schimbate (ce trimitem la PUT). Câmpurile numerice goale sunt erori, nu „0”. */
export function settingsPatch(form, current) {
  return diffObject(form, current, {});
}

/** Valoare numerică din câmp (acceptă virgulă); null dacă e gol sau invalid. */
export function parseNumberInput(text, { integer = true } = {}) {
  const raw = String(text ?? "").trim().replace(",", ".");
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return integer ? (Number.isInteger(n) ? n : null) : n;
}
