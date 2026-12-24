// „Administrare domenii” (Admin): funcțiile pure ale paginii.
// Rulare: node --test src/pages/Admin/AdminDomains/adminDomainsView.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildQuery,
  daysLeftLabel,
  emptyPurchaseForm,
  formatAmounts,
  periodPreset,
  plusOneYear,
  newRequestPayload,
  purchasePayload,
  renewalPayload,
} from "./adminDomainsView.js";

const NOW = new Date("2027-03-01T10:00:00Z");

test("formularul de achiziție: precompletat din solicitare, cu cheie de idempotență și un an până la expirare", () => {
  const form = emptyPurchaseForm({ configuredDomain: "velora.ro", serviceId: "s1" }, NOW);
  assert.deepEqual([form.hostname, form.serviceId, form.purchasedAt, form.expiresAt], ["velora.ro", "s1", "2027-03-01", "2028-03-01"]);
  assert.ok(form.idempotencyKey.length > 8);
  assert.equal(plusOneYear("2028-02-29"), "2029-02-28");
});

test("achiziția: erori clare înainte de trimitere; corpul cererii fără câmpuri de card și cu aceeași cheie", () => {
  const empty = purchasePayload({ ...emptyPurchaseForm(null, NOW), hostname: "velora.com", expiresAt: "2027-01-01" });
  assert.deepEqual(Object.keys(empty.errors).sort(), ["amount", "expiresAt", "hostname", "registrantName", "registrantVerified", "serviceId"]);

  const form = { ...emptyPurchaseForm({ configuredDomain: "velora.ro", serviceId: "s1" }, NOW), registrantName: "Velora SRL", registrantTaxId: "RO123", registrantVerified: true, amount: "72,50" };
  const { errors, body } = purchasePayload(form, { requestId: "r1" });
  assert.deepEqual(errors, {});
  assert.equal(body.domainRequestId, "r1");
  assert.equal(body.cost.amount, "72,50");
  assert.equal(body.cost.idempotencyKey, body.idempotencyKey);
  assert.doesNotMatch(JSON.stringify(body), /"(cardNumber|cvc|cvv|expiry|pan)"/i);
  assert.equal(purchasePayload({ ...form, registrantType: "PERSON" }).body.registrantTaxId, null, "CUI doar pentru firmă");
});

test("reînnoirea, sumele pe monede, perioadele și zilele rămase", () => {
  assert.deepEqual(Object.keys(renewalPayload({ amount: "", newExpiresAt: "" }).errors), ["amount", "newExpiresAt"]);
  assert.equal(formatAmounts({ RON: 7250, EUR: 1200 }).replace(/\s/g, " "), "72,50 lei + 12,00 EUR");
  assert.equal(formatAmounts({}).replace(/\s/g, " "), "0,00 lei");
  assert.deepEqual(periodPreset("month", NOW), { from: "2027-03-01", to: "2027-03-01" });
  assert.deepEqual(periodPreset("lastYear", NOW), { from: "2026-01-01", to: "2026-12-31" });
  assert.deepEqual([daysLeftLabel(0), daysLeftLabel(1), daysLeftLabel(12)], ["expirat", "mâine", "în 12 zile"]);
  assert.equal(buildQuery({ q: "velora", stage: "", page: 2 }), "?q=velora&page=2");
});

test("„Adaugă domeniu”: furnizor eligibil cu locuri libere, magazin obligatoriu, domeniu .ro opțional", () => {
  const vendor = { id: "v1", eligible: true, available: 1 };
  assert.deepEqual(Object.keys(newRequestPayload({ serviceId: "" }, null).errors).sort(), ["serviceId", "vendor"]);
  assert.match(newRequestPayload({ serviceId: "s1" }, { ...vendor, eligible: false }).errors.vendor, /Pro sau Business/);
  assert.match(newRequestPayload({ serviceId: "s1" }, { ...vendor, available: 0 }).errors.vendor, /nu mai are domenii/);
  assert.equal(newRequestPayload({ serviceId: "s1", preferredDomain: "atelier.com" }, vendor).errors.preferredDomain, "Domeniile incluse sunt .ro.");
  const { errors, body } = newRequestPayload({ serviceId: "s1", preferredDomain: " atelier.ro ", notes: "  al doilea magazin " }, vendor);
  assert.deepEqual(errors, {});
  assert.deepEqual(body, { vendorId: "v1", serviceId: "s1", preferredDomain: "atelier.ro", notes: "al doilea magazin" });
  assert.deepEqual(newRequestPayload({ serviceId: "s1" }, vendor).body, { vendorId: "v1", serviceId: "s1", preferredDomain: null, notes: null });
});
