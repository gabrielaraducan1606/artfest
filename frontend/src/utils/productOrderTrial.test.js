// „Încearcă produsul ca un client”: câmpurile din configurația curentă, prețul instant prin regula coșului,
// corpul cererii (doar configurația) și ținta de corectare. Fără rețea.
// Rulare: node --test src/utils/productOrderTrial.test.js

import { test } from "node:test";
import assert from "node:assert/strict";

import { trialFields, trialIssueTarget, trialPrice, trialRequestBody } from "./productOrderTrial.js";

const form = {
  title: "Tricou personalizat",
  description: "text lung care nu trebuie trimis",
  images: ["https://cdn.test/a.jpg"],
  orderMode: "OPTIONS",
  price: "60",
  availability: "READY",
  readyQty: "5",
  optionsSchema: [
    { key: "marime", label: "Mărime", required: true, values: [{ id: "v1", value: "S", label: "S" }, { id: "v2", value: "XL", label: "XL", priceDeltaCents: 1000 }] },
    { key: "culoare_membru", label: "Culoare", required: true, options: ["Alb", "Negru"] },
  ],
  customSchema: [
    { key: "text", label: "Text imprimat", type: "text", required: true },
    { key: "nume_membru", label: "Nume", type: "text", required: true },
  ],
  repeatedGroups: [{ key: "familie", itemLabel: "Membru", minItems: 2, maxItems: 4, fields: [{ key: "nume_membru" }, { key: "culoare_membru", source: "option" }] }],
};

test("câmpurile clientului: variantele de sus separate de cele din grupul repetat; personalizarea fără câmpurile grupului", () => {
  const f = trialFields(form);
  assert.deepEqual(f.variants.map((v) => v.key), ["marime"]);
  assert.deepEqual(f.custom.map((c) => c.key), ["text"]);
  assert.equal(f.groups.length, 1);
  assert.deepEqual([f.groups[0].min, f.groups[0].max, f.groups[0].label], [2, 4, "Membru"]);
  assert.ok(f.groups[0].fields.find((x) => x.key === "culoare_membru").variant);
});

test("prețul instant = regula coșului (bază + diferența variantei)", () => {
  const p = trialPrice(form, { selectedOptions: { marime: "XL" }, qty: 2 });
  assert.deepEqual([p.unitPriceCents, p.variantDeltaCents, p.lineTotalCents], [7000, 1000, 14000]);
  // fără variante în modul „gata de cumpărare”: prețul de bază
  assert.equal(trialPrice({ ...form, orderMode: "READY_TO_BUY" }, { selectedOptions: { marime: "XL" } }).unitPriceCents, 6000);
});

test("cererea de simulare: doar configurația și alegerile (fără titlu, descriere, imagini)", () => {
  const body = trialRequestBody(form, { selectedOptions: { marime: "S" }, qty: "3" }, "p-1");
  assert.equal(body.productId, "p-1");
  assert.deepEqual(Object.keys(body.draft).sort(), ["availability", "customSchema", "leadTimeDays", "nextShipDate", "optionsSchema", "orderMode", "price", "readyQty", "repeatedGroups"].sort());
  assert.equal(body.choice.qty, 3);
});

test("problema din simulare duce la câmpul de corectat (aceleași ținte ca verificarea de publicare)", () => {
  const t = trialIssueTarget({ target: "options", key: "marime" });
  assert.equal(t.step, "customization");
  assert.equal(t.anchors[0], "option-values-marime");
  assert.equal(trialIssueTarget({ target: "custom" }).section, "custom");
  assert.equal(trialIssueTarget({ target: "price" }).section, "price");
  assert.equal(trialIssueTarget({ target: "stock" }).section, "delivery");
});
