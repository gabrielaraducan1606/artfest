// Rulare: node --test src/pages/Admin/AdminVendorPlansPage/adminSubscriptionBilling.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { endOfDayIso, invoicingModeText, requestActions, toDateInput } from "./adminSubscriptionBilling.js";

test("acțiunile pe o cerere: reîncercarea după un răspuns pierdut cere confirmare", () => {
  const actions = (status, mode = "live", livemode = true) => requestActions({ status, livemode }, mode);
  assert.deepEqual(actions("NEEDS_REVIEW"), { retry: true, confirm: true, link: true });
  assert.deepEqual(actions("FAILED"), { retry: true, confirm: false, link: true });
  for (const status of ["PENDING", "ISSUING", "ISSUED"]) assert.deepEqual(actions(status), { retry: false, confirm: false, link: false });
  assert.equal(actions("FAILED", "simulate").link, false);
  assert.equal(actions("FAILED", "live", false).link, false);
});

test("ultima zi a ofertei e inclusă și se afișează la fel după salvare", () => {
  assert.equal(toDateInput(endOfDayIso("2027-01-31")), "2027-01-31");
  assert.equal(endOfDayIso(""), null);
  assert.equal(toDateInput(null), "");
});

test("configurarea incompletă e spusă clar", () => {
  assert.match(invoicingModeText({ mode: "record", missing: ["SERIE"] }), /SERIE.*doar înregistrate/);
  assert.match(invoicingModeText({ mode: "off" }), /oprită/);
});
