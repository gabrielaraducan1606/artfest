// Rulare: node --test src/features/planServices/planServicesView.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { CONTACT_TEXT as BACKEND_CONTACT_TEXT } from "../../../../backend/src/services/planServices/common.js";
import {
  CONTACT_TEXT,
  dayOptions,
  describeSection,
  formatDayLabel,
  formatMeetingWhen,
  formatTime,
  slotsForDay,
  validatePhone,
} from "./planServicesView.js";
import { subscriptionCheckoutUrl } from "../../config/vendorNavigation.js";

test("textul de contact e identic cu cel din backend (email, dashboard, înainte de plată)", () => {
  assert.equal(CONTACT_TEXT, BACKEND_CONTACT_TEXT);
});

test("datele se afișează în ora României, indiferent de fusul browserului (vară și iarnă)", () => {
  assert.equal(formatMeetingWhen("2027-03-29T05:00:00.000Z"), "Luni, 29 martie 2027, ora 08:00");
  assert.equal(formatMeetingWhen("2027-01-04T06:00:00.000Z"), "Luni, 4 ianuarie 2027, ora 08:00");
  assert.equal(formatTime("2026-10-26T06:30:00.000Z"), "08:30");
  assert.equal(formatDayLabel("2027-03-28"), "Duminică, 28 martie");
});

test("selectorul de zile și ore folosește doar intervalele primite de la server", () => {
  const days = [
    { date: "2027-01-04", slots: [{ startsAt: "a", time: "08:00" }, { startsAt: "b", time: "08:30" }] },
    { date: "2027-01-05", slots: [] },
  ];
  assert.deepEqual(dayOptions(days), [{ value: "2027-01-04", label: "Luni, 4 ianuarie (2 intervale)" }]);
  assert.equal(slotsForDay(days, "2027-01-04").length, 2);
  assert.deepEqual(slotsForDay(days, "2027-01-09"), []);
});

test("telefon: validare minimă", () => {
  assert.equal(validatePhone("0722 123 456"), "");
  assert.equal(validatePhone("+40 722 123 456"), "");
  assert.ok(validatePhone(""));
  assert.ok(validatePhone("07a"));
  assert.ok(validatePhone("0722"));
});

test("secțiunea din dashboard: Basic, migrație lipsă, plan plătit", () => {
  assert.equal(describeSection({ plan: { isPaidPlan: false } }).mode, "basic");
  assert.equal(describeSection({ plan: { isPaidPlan: true, name: "Pro" }, available: false }).mode, "unavailable");
  const paid = describeSection({
    plan: { isPaidPlan: true, name: "Business" },
    available: true,
    domainRequests: [{ id: "d1", status: "OPEN" }, { id: "d2", status: "OPEN" }],
    meeting: null,
    canSchedule: true,
  });
  assert.equal(paid.welcome, "Bun venit în Artfest Business!");
  assert.equal(paid.showContactText, true);
  assert.equal(paid.extraDomains.length, 1);
  const done = describeSection({ plan: { isPaidPlan: true, name: "Pro" }, available: true, domainRequests: [{ status: "COMPLETED" }] });
  assert.equal(done.showContactText, false);
});

test("punctele de acces duc în „Abonament și plăți” cu planul și perioada preselectate", () => {
  assert.equal(subscriptionCheckoutUrl("pro", "year"), "/setari?tab=subscription&plan=pro&period=year");
  assert.equal(subscriptionCheckoutUrl("altceva"), "/setari?tab=subscription&period=month");
});
