// backend/src/services/planServices/meetingAvailability.js
//
// Disponibilitatea pentru discuțiile telefonice (domeniu + configurarea magazinului).
// Funcții PURE: fără DB, fără rețea. Toate orele de program sunt ORE LOCALE în fusul calendarului
// (implicit Europe/Bucharest); conversia în UTC se face pentru fiecare zi, deci schimbarea
// orei de vară / iarnă nu mută intervalele (08:00 rămâne 08:00 local tot anul).
//
// Configurația (MeetingCalendar.availability), editabilă din Admin, fără deploy:
//   workingDays        zilele lucrătoare, ISO: 1 = luni ... 7 = duminică
//   hours              intervalele de program [{ start: "08:00", end: "16:00" }]
//   breaks             pauzele zilnice, în aceleași ore locale
//   durationMinutes    durata unei discuții (implicit 30)
//   daysOff            zilele libere ("YYYY-MM-DD", dată locală)
//   blocked            intervale blocate punctual [{ start: ISO, end: ISO, reason }]
//   bookingWindowDays  câte zile înainte se poate programa
//   minNoticeMinutes   cât de devreme față de acum poate începe cel mai apropiat interval

import { z } from "zod";

export const DEFAULT_CALENDAR_KEY = "artfest-domenii";
export const DEFAULT_TIMEZONE = "Europe/Bucharest";
export const MEETING_TYPES = Object.freeze(["DOMAIN_SETUP"]); // azi doar discuții telefonice

export const DEFAULT_AVAILABILITY = Object.freeze({
  workingDays: [1, 2, 3, 4, 5],
  hours: [{ start: "08:00", end: "16:00" }],
  breaks: [],
  durationMinutes: 30,
  daysOff: [],
  blocked: [],
  bookingWindowDays: 30,
  minNoticeMinutes: 60,
});

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const YMD = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

const minutesOf = (hm) => {
  const [h, m] = hm.split(":").map(Number);
  return h * 60 + m;
};

const Range = z
  .object({ start: z.string().regex(HM, "Ora trebuie să fie în formatul HH:MM."), end: z.string().regex(HM, "Ora trebuie să fie în formatul HH:MM.") })
  .strict()
  .refine((r) => minutesOf(r.start) < minutesOf(r.end), "Ora de început trebuie să fie înaintea orei de final.");

const Blocked = z
  .object({
    start: z.coerce.date(),
    end: z.coerce.date(),
    reason: z.string().trim().max(200).optional().default(""),
  })
  .strict()
  .refine((b) => b.start < b.end, "Intervalul blocat trebuie să aibă începutul înaintea finalului.");

const sortedRanges = (ranges) => [...ranges].sort((a, b) => minutesOf(a.start) - minutesOf(b.start));
const overlapping = (ranges) => sortedRanges(ranges).some((r, i, all) => i > 0 && minutesOf(r.start) < minutesOf(all[i - 1].end));

export const AvailabilitySchema = z
  .object({
    workingDays: z.array(z.number().int().min(1).max(7)).max(7),
    hours: z.array(Range).min(1, "Adaugă cel puțin un interval orar.").max(6),
    breaks: z.array(Range).max(6).default([]),
    durationMinutes: z.number().int().min(10).max(180),
    daysOff: z.array(z.string().regex(YMD, "Ziua liberă trebuie să fie în formatul AAAA-LL-ZZ.")).max(400).default([]),
    blocked: z.array(Blocked).max(300).default([]),
    bookingWindowDays: z.number().int().min(1).max(180),
    minNoticeMinutes: z.number().int().min(0).max(7 * 24 * 60),
  })
  .strict()
  .refine((a) => !overlapping(a.hours), { message: "Intervalele orare se suprapun.", path: ["hours"] })
  .transform((a) => ({
    ...a,
    workingDays: [...new Set(a.workingDays)].sort(),
    hours: sortedRanges(a.hours),
    breaks: sortedRanges(a.breaks),
    daysOff: [...new Set(a.daysOff)].sort(),
    blocked: a.blocked.map((b) => ({ start: b.start.toISOString(), end: b.end.toISOString(), reason: b.reason })),
  }));

/** Configurația salvată, completată cu valorile implicite; o valoare invalidă cade pe implicit. */
export function normalizeAvailability(raw) {
  const merged = { ...DEFAULT_AVAILABILITY, ...(raw && typeof raw === "object" ? raw : {}) };
  const parsed = AvailabilitySchema.safeParse(merged);
  return parsed.success ? parsed.data : AvailabilitySchema.parse({ ...DEFAULT_AVAILABILITY });
}

/* ---------- fus orar, fără biblioteci ---------- */

const formatters = new Map();
function formatterFor(timeZone) {
  if (!formatters.has(timeZone)) {
    formatters.set(
      timeZone,
      new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
    );
  }
  return formatters.get(timeZone);
}

/** Data și ora locală a unui moment: { ymd: "2026-03-29", hm: "08:00", weekday: 1..7 }. */
export function localParts(date, timeZone = DEFAULT_TIMEZONE) {
  const p = Object.fromEntries(formatterFor(timeZone).formatToParts(new Date(date)).map((x) => [x.type, x.value]));
  const ymd = `${p.year}-${p.month}-${p.day}`;
  return { ymd, hm: `${p.hour}:${p.minute}`, second: Number(p.second), weekday: weekdayOf(ymd) };
}

const offsetMs = (ts, timeZone) => {
  const { ymd, hm, second } = localParts(new Date(ts), timeZone);
  const [y, m, d] = ymd.split("-").map(Number);
  const [h, min] = hm.split(":").map(Number);
  return Date.UTC(y, m - 1, d, h, min, second) - Math.floor(ts / 1000) * 1000;
};

/** Ziua săptămânii unei date calendaristice: 1 = luni ... 7 = duminică (nu depinde de fus). */
export function weekdayOf(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  return ((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7) + 1;
}

export function addDays(ymd, days) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * Ora locală -> momentul UTC. null dacă ora nu există în ziua respectivă (ora sărită la trecerea
 * la ora de vară). La ora repetată (trecerea la ora de iarnă) se alege prima apariție.
 */
export function zonedTimeToUtc(ymd, hm, timeZone = DEFAULT_TIMEZONE) {
  const [y, m, d] = ymd.split("-").map(Number);
  const [h, min] = hm.split(":").map(Number);
  const wall = Date.UTC(y, m - 1, d, h, min);
  const candidates = new Set([wall - offsetMs(wall, timeZone), wall - offsetMs(wall - 3 * 3600e3, timeZone), wall - offsetMs(wall + 3 * 3600e3, timeZone)]);
  const valid = [...candidates]
    .filter((ts) => {
      const local = localParts(new Date(ts), timeZone);
      return local.ymd === ymd && local.hm === hm;
    })
    .sort((a, b) => a - b);
  return valid.length ? new Date(valid[0]) : null;
}

/* ---------- intervalele disponibile ---------- */

const overlaps = (aStart, aEnd, bStart, bEnd) => aStart < bEnd && bStart < aEnd;

/**
 * Intervalele LIBERE și viitoare, grupate pe zile.
 * @param {object} args
 * @param {object} args.availability  configurația (se normalizează)
 * @param {string} [args.timeZone]
 * @param {Date}   args.now
 * @param {{ startsAt: Date, endsAt: Date }[]} [args.busy]  programările active ale calendarului
 * @param {string} [args.fromYmd] [args.toYmd]  limitează zilele (în fereastra permisă)
 * @returns {{ date: string, weekday: number, slots: { startsAt: string, endsAt: string, time: string }[] }[]}
 */
export function computeAvailableSlots({ availability, timeZone = DEFAULT_TIMEZONE, now, busy = [], fromYmd, toYmd }) {
  const cfg = normalizeAvailability(availability);
  const nowMs = new Date(now).getTime();
  const earliest = nowMs + cfg.minNoticeMinutes * 60e3;
  const today = localParts(new Date(nowMs), timeZone).ymd;
  const lastDay = addDays(today, cfg.bookingWindowDays);
  const first = fromYmd && fromYmd > today ? fromYmd : today;
  const last = toYmd && toYmd < lastDay ? toYmd : lastDay;

  const busyMs = busy.map((b) => [new Date(b.startsAt).getTime(), new Date(b.endsAt).getTime()]);
  const blockedMs = cfg.blocked.map((b) => [new Date(b.start).getTime(), new Date(b.end).getTime()]);
  const daysOff = new Set(cfg.daysOff);
  const duration = cfg.durationMinutes;
  const days = [];

  for (let ymd = first; ymd <= last; ymd = addDays(ymd, 1)) {
    const weekday = weekdayOf(ymd);
    if (!cfg.workingDays.includes(weekday) || daysOff.has(ymd)) continue;

    const slots = [];
    for (const range of cfg.hours) {
      for (let start = minutesOf(range.start); start + duration <= minutesOf(range.end); start += duration) {
        const end = start + duration;
        if (cfg.breaks.some((b) => overlaps(start, end, minutesOf(b.start), minutesOf(b.end)))) continue;

        const hm = `${String(Math.floor(start / 60)).padStart(2, "0")}:${String(start % 60).padStart(2, "0")}`;
        const startsAt = zonedTimeToUtc(ymd, hm, timeZone);
        if (!startsAt) continue;
        const s = startsAt.getTime();
        const e = s + duration * 60e3;
        if (s < earliest) continue;
        if (blockedMs.some(([bs, be]) => overlaps(s, e, bs, be))) continue;
        if (busyMs.some(([bs, be]) => overlaps(s, e, bs, be))) continue;
        slots.push({ startsAt: new Date(s).toISOString(), endsAt: new Date(e).toISOString(), time: hm });
      }
    }
    if (slots.length) days.push({ date: ymd, weekday, slots });
  }
  return days;
}

/** Intervalul cerut e unul dintre cele libere acum (verificarea finală se face în tranzacție). */
export function findSlot(days, startsAt) {
  const iso = new Date(startsAt).toISOString();
  for (const day of days) {
    const slot = day.slots.find((s) => s.startsAt === iso);
    if (slot) return slot;
  }
  return null;
}
