// Disponibilitatea discuțiilor telefonice: funcții pure, fără DB și fără rețea.
// Rulare: node --test src/services/planServices/meetingAvailability.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AvailabilitySchema,
  DEFAULT_AVAILABILITY,
  computeAvailableSlots,
  findSlot,
  localParts,
  normalizeAvailability,
  weekdayOf,
  zonedTimeToUtc,
} from "./meetingAvailability.js";
import { normalizeDomain, normalizePhone } from "./common.js";

const at = (iso) => new Date(iso);
const allSlots = (days) => days.flatMap((d) => d.slots);

test("programul implicit: luni-vineri, 08:00-16:00, 30 de minute, Europe/Bucharest", () => {
  // vineri 4 decembrie 2026, 06:00 ora României (iarna, UTC+2)
  const days = computeAvailableSlots({ availability: {}, now: at("2026-12-04T04:00:00Z") });
  const first = days[0];
  assert.equal(first.date, "2026-12-04");
  assert.equal(first.slots.length, 16);
  assert.equal(first.slots[0].time, "08:00");
  assert.equal(first.slots[0].startsAt, "2026-12-04T06:00:00.000Z");
  assert.equal(first.slots.at(-1).time, "15:30"); // ultimul interval se termină la 16:00
  // weekendul lipsește
  assert.ok(!days.some((d) => d.weekday >= 6));
  assert.equal(days[1].date, "2026-12-07"); // luni
});

test("doar intervale viitoare, cu preavizul minim", () => {
  // 10:10 ora României; preaviz 60 de minute -> primul interval 11:30
  const days = computeAvailableSlots({ availability: {}, now: at("2026-12-04T08:10:00Z") });
  assert.equal(days[0].slots[0].time, "11:30");
  const none = computeAvailableSlots({ availability: { minNoticeMinutes: 0 }, now: at("2026-12-04T14:10:00Z") });
  assert.equal(none[0].date, "2026-12-07"); // după 16:00 nu mai e nimic azi
});

test("ora de vară: 08:00 rămâne 08:00 local (UTC+2 vineri, UTC+3 luni)", () => {
  // trecerea la ora de vară: duminică 28 martie 2027, 03:00 -> 04:00
  const days = computeAvailableSlots({ availability: {}, now: at("2027-03-26T04:00:00Z") });
  const friday = days.find((d) => d.date === "2027-03-26");
  const monday = days.find((d) => d.date === "2027-03-29");
  assert.equal(friday.slots[0].startsAt, "2027-03-26T06:00:00.000Z");
  assert.equal(monday.slots[0].startsAt, "2027-03-29T05:00:00.000Z");
  assert.equal(monday.slots.length, 16);
});

test("ora de iarnă: 08:00 local la UTC+2 după 25 octombrie 2026", () => {
  const days = computeAvailableSlots({ availability: {}, now: at("2026-10-23T04:00:00Z") });
  assert.equal(days.find((d) => d.date === "2026-10-23").slots[0].startsAt, "2026-10-23T05:00:00.000Z");
  assert.equal(days.find((d) => d.date === "2026-10-26").slots[0].startsAt, "2026-10-26T06:00:00.000Z");
});

test("ora sărită nu există, ora repetată alege prima apariție", () => {
  assert.equal(zonedTimeToUtc("2027-03-28", "03:30"), null);
  assert.equal(zonedTimeToUtc("2026-10-25", "03:30").toISOString(), "2026-10-25T00:30:00.000Z");
  assert.equal(localParts(at("2026-10-25T01:30:00Z")).hm, "03:30"); // a doua apariție, tot 03:30
  // un program care include ora sărită nu produce intervale inexistente
  const days = computeAvailableSlots({
    availability: { workingDays: [7], hours: [{ start: "02:00", end: "05:00" }], durationMinutes: 60, minNoticeMinutes: 0 },
    now: at("2027-03-27T00:00:00Z"),
  });
  assert.deepEqual(days.find((d) => d.date === "2027-03-28").slots.map((s) => s.time), ["02:00", "04:00"]);
});

test("zile libere, pauze, intervale blocate și programări existente", () => {
  const now = at("2026-12-07T04:00:00Z"); // luni 06:00
  const availability = {
    daysOff: ["2026-12-08"],
    breaks: [{ start: "12:00", end: "13:00" }],
    blocked: [{ start: "2026-12-07T08:00:00Z", end: "2026-12-07T09:00:00Z", reason: "ședință" }], // 10:00-11:00 local
  };
  const busy = [{ startsAt: at("2026-12-07T06:00:00Z"), endsAt: at("2026-12-07T06:30:00Z") }]; // 08:00
  const days = computeAvailableSlots({ availability, now, busy });
  const monday = days.find((d) => d.date === "2026-12-07").slots.map((s) => s.time);
  assert.ok(!monday.includes("08:00"));
  assert.ok(!monday.includes("10:00") && !monday.includes("10:30"));
  assert.ok(!monday.includes("12:00") && !monday.includes("12:30"));
  assert.ok(monday.includes("08:30") && monday.includes("13:00"));
  assert.ok(!days.some((d) => d.date === "2026-12-08"));
});

test("fereastra de programare limitează zilele", () => {
  const days = computeAvailableSlots({ availability: { bookingWindowDays: 3 }, now: at("2026-12-07T04:00:00Z") });
  assert.deepEqual(days.map((d) => d.date), ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10"]);
});

test("durata configurabilă și findSlot", () => {
  const days = computeAvailableSlots({ availability: { durationMinutes: 45 }, now: at("2026-12-07T04:00:00Z") });
  const monday = days[0];
  assert.deepEqual(monday.slots.slice(0, 3).map((s) => s.time), ["08:00", "08:45", "09:30"]);
  assert.ok(findSlot(days, monday.slots[1].startsAt));
  assert.equal(findSlot(days, "2026-12-07T06:10:00Z"), null); // nu e început de interval
});

test("validarea configurației din Admin", () => {
  assert.equal(AvailabilitySchema.safeParse({ ...DEFAULT_AVAILABILITY, hours: [{ start: "16:00", end: "08:00" }] }).success, false);
  assert.equal(AvailabilitySchema.safeParse({ ...DEFAULT_AVAILABILITY, hours: [] }).success, false);
  assert.equal(
    AvailabilitySchema.safeParse({ ...DEFAULT_AVAILABILITY, hours: [{ start: "08:00", end: "12:00" }, { start: "11:00", end: "14:00" }] }).success,
    false
  );
  assert.equal(AvailabilitySchema.safeParse({ ...DEFAULT_AVAILABILITY, daysOff: ["25.12.2026"] }).success, false);
  assert.equal(AvailabilitySchema.safeParse({ ...DEFAULT_AVAILABILITY, extra: 1 }).success, false);
  const ok = AvailabilitySchema.parse({ ...DEFAULT_AVAILABILITY, workingDays: [5, 1, 1], hours: [{ start: "13:00", end: "16:00" }, { start: "08:00", end: "12:00" }] });
  assert.deepEqual(ok.workingDays, [1, 5]);
  assert.equal(ok.hours[0].start, "08:00");
  // o configurație stricată în DB cade pe programul implicit, nu blochează pagina
  assert.deepEqual(normalizeAvailability({ hours: "x" }).hours, DEFAULT_AVAILABILITY.hours);
});

test("ziua săptămânii nu depinde de fus", () => {
  assert.equal(weekdayOf("2026-12-07"), 1);
  assert.equal(weekdayOf("2026-12-13"), 7);
});

test("telefon și domeniu: doar formatul", () => {
  assert.equal(normalizePhone("0722 123 456"), "0722123456");
  assert.equal(normalizePhone("+40 (722) 123-456"), "+40722123456");
  assert.equal(normalizePhone("abc"), null);
  assert.equal(normalizePhone("123"), null);
  assert.equal(normalizeDomain(""), null);
  assert.equal(normalizeDomain("Atelierul-Meu"), "atelierul-meu.ro");
  assert.equal(normalizeDomain("https://www.atelier.ro/pagina"), "atelier.ro");
  assert.equal(normalizeDomain("-rau.ro"), undefined);
  assert.equal(normalizeDomain("a..ro"), undefined);
  assert.equal(allSlots([]).length, 0);
});
