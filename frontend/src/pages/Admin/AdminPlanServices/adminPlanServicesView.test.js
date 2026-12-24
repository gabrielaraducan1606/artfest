// Rulare: node --test src/pages/Admin/AdminPlanServices/adminPlanServicesView.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  availabilityToForm,
  bucharestToIso,
  buildQuery,
  calendarRange,
  datetimeLocalToIso,
  formToAvailability,
  formatMoney,
  groupByDay,
  localParts,
} from "./adminPlanServicesView.js";

test("ora României -> UTC, iarna și vara; ora sărită nu există", () => {
  assert.equal(bucharestToIso("2027-01-05", "08:00"), "2027-01-05T06:00:00.000Z");
  assert.equal(bucharestToIso("2027-03-29", "08:00"), "2027-03-29T05:00:00.000Z");
  assert.equal(bucharestToIso("2027-03-28", "03:30"), null);
  assert.equal(datetimeLocalToIso("2027-01-05T18:00"), "2027-01-05T16:00:00.000Z");
  assert.equal(datetimeLocalToIso("05.01.2027 18:00"), null);
  assert.deepEqual(localParts("2027-03-29T05:00:00.000Z"), { ymd: "2027-03-29", hm: "08:00" });
});

test("săptămâna calendarului: luni-duminică, inclusiv peste schimbarea orei", () => {
  const week = calendarRange("week", "2027-03-31"); // miercuri
  assert.equal(week.days[0], "2027-03-29");
  assert.equal(week.days.length, 7);
  assert.equal(week.from, "2027-03-28T21:00:00.000Z"); // luni 00:00 ora de vară
  assert.equal(week.to, "2027-04-04T21:00:00.000Z");
  const crossing = calendarRange("week", "2027-03-26");
  assert.equal(crossing.from, "2027-03-21T22:00:00.000Z"); // luni 22 martie, ora de iarnă
  assert.equal(crossing.to, "2027-03-28T21:00:00.000Z"); // luni 29 martie, ora de vară
  const day = calendarRange("day", "2027-01-05");
  assert.deepEqual([day.from, day.to], ["2027-01-04T22:00:00.000Z", "2027-01-05T22:00:00.000Z"]);
});

test("programările se grupează pe ziua locală, în ordinea orei", () => {
  const days = ["2027-01-04", "2027-01-05"];
  const grouped = groupByDay(
    [
      { id: "b", startsAt: "2027-01-05T08:00:00Z" },
      { id: "a", startsAt: "2027-01-05T06:00:00Z" },
      { id: "late", startsAt: "2027-01-04T22:30:00Z" }, // 00:30 pe 5 ianuarie, ora României
      { id: "out", startsAt: "2027-01-09T08:00:00Z" },
    ],
    days
  );
  assert.deepEqual(grouped["2027-01-05"].map((m) => m.id), ["late", "a", "b"]);
  assert.deepEqual(grouped["2027-01-04"], []);
});

test("formularul de disponibilitate: dus-întors", () => {
  const server = {
    workingDays: [1, 2, 3, 4, 5],
    hours: [{ start: "08:00", end: "16:00" }],
    breaks: [],
    durationMinutes: 30,
    bookingWindowDays: 30,
    minNoticeMinutes: 60,
    daysOff: ["2026-12-25"],
    blocked: [],
  };
  const form = availabilityToForm(server);
  form.workingDays.push(6);
  form.breaks.push({ start: "12:00", end: "12:30" }, { start: "", end: "" });
  form.daysOff.push("2026-12-25", "");
  form.durationMinutes = "45";
  const body = formToAvailability(form);
  assert.deepEqual(body.workingDays, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(body.breaks, [{ start: "12:00", end: "12:30" }]);
  assert.deepEqual(body.daysOff, ["2026-12-25"]);
  assert.equal(body.durationMinutes, 45);
});

test("sume și interogări", () => {
  assert.equal(formatMoney(9900).replace(/\s/g, " "), "99 lei");
  assert.equal(formatMoney(24917).replace(/\s/g, " "), "249,17 lei");
  assert.equal(buildQuery({ q: "ana", plan: "", page: 2, x: null }), "q=ana&page=2");
});
