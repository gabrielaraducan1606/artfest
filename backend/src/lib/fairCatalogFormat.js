// backend/src/lib/fairCatalogFormat.js
//
// Funcții pure pentru catalogul public al târgului și rezervări: telefon, texte, date (Europe/Bucharest),
// hash-uri. Fără acces la baza de date.

import crypto from "node:crypto";
import { ARTFEST_FAIR_TIMEZONE } from "../config/artfestFair.js";

/** Normalizează un număr de telefon la E.164; null = invalid. RO: mobil 07…, fix 02… / 03…; străin: +… */
export function normalizePhone(raw) {
  const s = String(raw ?? "").trim();
  if (!s || s.length > 30) return null;
  if (!/^[+\d\s().-]+$/.test(s)) return null;
  let digits = s.replace(/[^\d+]/g, "");
  if (digits.indexOf("+") > 0) return null;
  if (digits.startsWith("00")) digits = `+${digits.slice(2)}`;
  if (digits.startsWith("+40")) digits = `0${digits.slice(3)}`;
  else if (digits.startsWith("40") && digits.length === 11) digits = `0${digits.slice(2)}`;
  if (digits.startsWith("0")) {
    // România: 10 cifre, mobil 07, fix 02 / 03
    if (!/^0[237]\d{8}$/.test(digits)) return null;
    return `+40${digits.slice(1)}`;
  }
  if (digits.startsWith("+")) {
    if (!/^\+[1-9]\d{7,14}$/.test(digits)) return null;
    return digits;
  }
  return null;
}

/** Afișare locală: +40712345678 -> 0712 345 678 */
export function formatPhoneDisplay(e164) {
  const s = String(e164 || "");
  if (/^\+40\d{9}$/.test(s)) {
    const local = `0${s.slice(3)}`;
    return `${local.slice(0, 4)} ${local.slice(4, 7)} ${local.slice(7)}`;
  }
  return s;
}

export function sha256(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

/** Text liber pe un rând / mai multe rânduri, fără caractere de control. */
export function cleanText(value, max, { multiline = false } = {}) {
  if (value === undefined || value === null) return "";
  let s = String(value);
  s = multiline ? s.replace(/\r\n?/g, "\n").replace(/[^\S\n]+/g, " ") : s.replace(/\s+/g, " ");
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "").trim();
  return max ? s.slice(0, max) : s;
}

/** Numele clientului: litere obligatorii, fără cifre multe / linkuri. */
export function validCustomerName(name, { min = 3, max = 120 } = {}) {
  const s = cleanText(name, max + 1);
  if (s.length < min || s.length > max) return null;
  if (!/\p{L}/u.test(s)) return null;
  if (/https?:|www\.|[<>]/i.test(s)) return null;
  if ((s.match(/\d/g) || []).length > 3) return null;
  return s;
}

/** Descriere publică din HTML / text: fără taguri, spații normalizate. */
export function plainDescription(html, max = 2000) {
  if (!html) return "";
  const text = String(html)
    .replace(/<\s*(script|style)\b[\s\S]*?<\s*\/\s*\1\s*>/gi, " ")
    .replace(/<\s*(br|\/p|\/div|\/li)\s*\/?>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
  return cleanText(text.replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]+/g, "\n"), max, { multiline: true })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function slugify(value, max = 80) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max);
}

/** Data calendaristică (YYYY-MM-DD) în fusul târgului. */
export function bucharestDate(d = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: ARTFEST_FAIR_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

export function isIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** Data (YYYY-MM-DD) -> DateTime pentru o coloană @db.Date. */
export function dateOnly(value) {
  return new Date(`${value}T00:00:00.000Z`);
}

export function dateOnlyString(d) {
  if (!d) return null;
  return new Date(d).toISOString().slice(0, 10);
}

/** 12345 -> "123,45 lei" */
export function formatLei(cents) {
  const n = Number(cents || 0) / 100;
  return `${n.toLocaleString("ro-RO", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} lei`;
}

/** Bucharest: „18.12.2026, 14:30” */
export function formatBucharestDateTime(d) {
  if (!d) return "";
  return new Intl.DateTimeFormat("ro-RO", {
    timeZone: ARTFEST_FAIR_TIMEZONE,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(d));
}

export function formatDateRo(isoDate) {
  if (!isoDate) return "";
  const [y, m, d] = String(isoDate).slice(0, 10).split("-");
  return `${d}.${m}.${y}`;
}
