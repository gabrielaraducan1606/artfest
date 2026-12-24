// src/pages/Admin/AdminPlanServices/adminPlanServicesView.js
//
// Logica pură pentru Admin „Abonamente furnizori” și „Întâlniri și programări”.
// Fără JSX și fără apeluri API. Toate datele calendaristice sunt în ora României.

export const TIME_ZONE = "Europe/Bucharest";

export const SUB_STATUS_OPTIONS = [
  ["", "Toate statusurile"],
  ["active", "Activ"],
  ["failed", "Plată eșuată"],
  ["canceling", "Anulare programată"],
  ["canceled", "Anulat"],
  ["expired", "Expirat"],
];
export const PLAN_OPTIONS = [
  ["", "Toate planurile"],
  ["pro", "Pro"],
  ["business", "Business"],
];
export const PERIOD_OPTIONS = [
  ["", "Lunar și anual"],
  ["month", "Lunar"],
  ["year", "Anual"],
];
export const DOMAIN_OPTIONS = [
  ["", "Orice stare a domeniului"],
  ["OPEN", "De contactat"],
  ["IN_PROGRESS", "În configurare"],
  ["COMPLETED", "Configurat"],
  ["CANCELLED", "Închis"],
  ["none", "Fără solicitare"],
];
export const DOMAIN_STATUS_LABELS = { OPEN: "De contactat", IN_PROGRESS: "În verificare / configurare", COMPLETED: "Configurat", CANCELLED: "Închis" };
export const MEETING_STATUS_OPTIONS = [
  ["SCHEDULED", "Programată"],
  ["COMPLETED", "Finalizată"],
  ["CANCELLED", "Anulată"],
  ["NO_ANSWER", "Furnizorul nu a răspuns"],
];
export const MEETING_STATUS_LABELS = Object.fromEntries(MEETING_STATUS_OPTIONS);
export const WEEKDAYS = [
  [1, "Luni"],
  [2, "Marți"],
  [3, "Miercuri"],
  [4, "Joi"],
  [5, "Vineri"],
  [6, "Sâmbătă"],
  [7, "Duminică"],
];

const fmt = (opts) => new Intl.DateTimeFormat("ro-RO", { timeZone: TIME_ZONE, ...opts });
const dateFmt = fmt({ day: "numeric", month: "short", year: "numeric" });
const dateTimeFmt = fmt({ day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
const timeFmt = fmt({ hour: "2-digit", minute: "2-digit" });
const dayHeadFmt = fmt({ weekday: "short", day: "numeric", month: "short" });
const partsFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

export const formatDate = (v) => (v ? dateFmt.format(new Date(v)) : "—");
export const formatDateTime = (v) => (v ? dateTimeFmt.format(new Date(v)) : "—");
export const formatTime = (v) => (v ? timeFmt.format(new Date(v)) : "");

export function formatMoney(cents, currency = "RON") {
  const value = Number(cents || 0) / 100;
  return `${value.toLocaleString("ro-RO", { minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 2 })} ${currency === "RON" ? "lei" : currency}`;
}

export const periodLabel = (p) => (p === "year" ? "Anual" : "Lunar");

/** Data și ora locală (România) a unui moment: { ymd, hm }. */
export function localParts(value) {
  const p = Object.fromEntries(partsFmt.formatToParts(new Date(value)).map((x) => [x.type, x.value]));
  return { ymd: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
}

export function addDays(ymd, n) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export function weekdayOf(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  return ((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7) + 1;
}

/** Ora locală a României -> ISO UTC; null dacă ora nu există (trecerea la ora de vară). */
export function bucharestToIso(ymd, hm) {
  const [y, m, d] = ymd.split("-").map(Number);
  const [h, min] = hm.split(":").map(Number);
  const wall = Date.UTC(y, m - 1, d, h, min);
  for (const guess of [wall - 2 * 3600e3, wall - 3 * 3600e3]) {
    const local = localParts(guess);
    if (local.ymd === ymd && local.hm === hm) return new Date(guess).toISOString();
  }
  return null;
}

/** <input type="datetime-local"> („YYYY-MM-DDTHH:MM”, ora României) -> ISO UTC. */
export function datetimeLocalToIso(value) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/.exec(String(value || ""));
  return m ? bucharestToIso(m[1], m[2]) : null;
}

/** Intervalul [from, to) cerut serverului pentru vizualizarea zi / săptămână (luni-duminică). */
export function calendarRange(view, anchorYmd) {
  if (view === "day") {
    return { days: [anchorYmd], from: bucharestToIso(anchorYmd, "00:00"), to: bucharestToIso(addDays(anchorYmd, 1), "00:00") };
  }
  const monday = addDays(anchorYmd, 1 - weekdayOf(anchorYmd));
  const days = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  return { days, from: bucharestToIso(monday, "00:00"), to: bucharestToIso(addDays(monday, 7), "00:00") };
}

export const dayHeading = (ymd) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return dayHeadFmt.format(new Date(Date.UTC(y, m - 1, d, 12)));
};

/** Programările grupate pe zilele afișate, în ordinea orei. */
export function groupByDay(meetings, days) {
  const map = Object.fromEntries(days.map((d) => [d, []]));
  for (const m of meetings) {
    const { ymd } = localParts(m.startsAt);
    if (map[ymd]) map[ymd].push(m);
  }
  for (const d of days) map[d].sort((a, b) => new Date(a.startsAt) - new Date(b.startsAt));
  return map;
}

export function buildQuery(params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  return q.toString();
}

/* ---------- disponibilitate (formular Admin) ---------- */

/** Configurația serverului -> starea formularului (texte editabile). */
export function availabilityToForm(a) {
  return {
    workingDays: [...(a?.workingDays || [])],
    hours: (a?.hours || []).map((r) => ({ ...r })),
    breaks: (a?.breaks || []).map((r) => ({ ...r })),
    durationMinutes: String(a?.durationMinutes ?? 30),
    bookingWindowDays: String(a?.bookingWindowDays ?? 30),
    minNoticeMinutes: String(a?.minNoticeMinutes ?? 60),
    daysOff: [...(a?.daysOff || [])],
    blocked: (a?.blocked || []).map((b) => ({ start: b.start, end: b.end, reason: b.reason || "" })),
  };
}

/** Formular -> corpul PUT (validarea finală e pe server). */
export function formToAvailability(form) {
  const int = (v) => Number.parseInt(v, 10);
  return {
    workingDays: [...form.workingDays].sort(),
    hours: form.hours.filter((r) => r.start && r.end),
    breaks: form.breaks.filter((r) => r.start && r.end),
    durationMinutes: int(form.durationMinutes),
    bookingWindowDays: int(form.bookingWindowDays),
    minNoticeMinutes: int(form.minNoticeMinutes),
    daysOff: [...new Set(form.daysOff.filter(Boolean))].sort(),
    blocked: form.blocked.filter((b) => b.start && b.end),
  };
}

export const errorMessage = (e, fallback = "Operațiunea nu a reușit.") => e?.data?.message || e?.message || fallback;
