// „Încearcă produsul ca un client”: aceleași reguli ca la coș (variante, preț pe combinații, personalizare,
// stoc), fără nicio scriere. Fără bază de date reală: stocul pe variante vine dintr-un db simulat doar de citire.
// Rulare: npm run -s test:backend:file -- src/services/productOrderSimulation.test.js

import { test } from "node:test";
import assert from "node:assert/strict";

import { draftProductFields, simulateProductOrder } from "./productOrderSimulation.js";

const draft = (extra = {}) => ({
  orderMode: "OPTIONS",
  price: "89.50",
  availability: "MADE_TO_ORDER",
  leadTimeDays: "4",
  readyQty: "",
  optionsSchema: [
    {
      key: "aroma",
      label: "Aromă",
      required: true,
      options: [
        { value: "lavanda", label: "Lavandă" },
        { value: "vanilie", label: "Vanilie", priceDeltaCents: 500 },
      ],
      combinationPriceOverrides: [{ selections: { aroma: "vanilie", marime: "mare" }, priceCents: 12000 }],
    },
    { key: "marime", label: "Mărime", required: true, options: [{ value: "mica", label: "Mică" }, { value: "mare", label: "Mare", priceDeltaCents: 2000 }] },
  ],
  customSchema: [{ key: "nume", label: "Nume pe etichetă", type: "text", required: true }],
  repeatedGroups: [],
  ...extra,
});

// db doar pentru citire: orice scriere ar arunca
function readOnlyDb(variants = []) {
  const deny = () => {
    throw new Error("scriere interzisă în simulare");
  };
  return {
    productVariant: { findMany: async () => variants, create: deny, update: deny, updateMany: deny, delete: deny },
    cartItem: { create: deny, upsert: deny },
    order: { create: deny },
  };
}

test("configurație completă: prețul final din regula coșului (diferențe + preț special pe combinație)", async () => {
  const r = await simulateProductOrder({
    draft: draft(),
    choice: { selectedOptions: { aroma: "vanilie", marime: "mica" }, customAnswers: { nume: "Ana" }, qty: 2 },
    db: readOnlyDb(),
  });
  assert.equal(r.canAddToCart, true);
  assert.deepEqual([r.price.unitPriceCents, r.price.lineTotalCents, r.price.pricingSource], [9450, 18900, "VARIANT_DELTAS"]);
  // combinația cu preț special: prețul final e cel setat de furnizor
  const special = await simulateProductOrder({ draft: draft(), choice: { selectedOptions: { aroma: "vanilie", marime: "mare" }, customAnswers: { nume: "Ana" } } });
  assert.deepEqual([special.price.unitPriceCents, special.price.pricingSource], [12000, "COMBINATION_OVERRIDE"]);
  assert.deepEqual(special.personalization, [{ label: "Nume pe etichetă", value: "Ana", photos: undefined }]);
});

test("alegeri lipsă: mesaje clare, cu câmpul de corectat; nu se poate adăuga în coș", async () => {
  const r = await simulateProductOrder({ draft: draft(), choice: { selectedOptions: { aroma: "lavanda" } } });
  assert.equal(r.canAddToCart, false);
  assert.ok(r.issues.some((i) => i.scope === "client" && i.key === "marime" && /Mărime/.test(i.message)));
  assert.ok(r.issues.some((i) => i.scope === "client" && i.target === "custom" && /Nume pe etichetă/.test(i.message)));
});

test("configurație greșită: variantă obligatorie fără valori -> problemă de configurare, nu ascunsă clientului", async () => {
  const bad = draft({
    optionsSchema: [{ key: "culoare", label: "Culoare", required: true, options: [] }],
    customSchema: [],
  });
  const r = await simulateProductOrder({ draft: bad, choice: {} });
  const issue = r.issues.find((i) => i.scope === "configuration" && i.key === "culoare");
  assert.ok(issue, JSON.stringify(r.issues));
  assert.equal(issue.target, "options");
  assert.equal(r.canAddToCart, false);
});

test("stoc: epuizat sau cantitate peste stoc -> semnalat; cerere de ofertă nu intră în coș", async () => {
  const soldOut = await simulateProductOrder({ draft: draft({ orderMode: "READY_TO_BUY", availability: "SOLD_OUT" }), choice: {} });
  assert.equal(soldOut.canAddToCart, false);
  assert.ok(soldOut.issues.some((i) => i.key === "availability"));
  const few = await simulateProductOrder({ draft: draft({ orderMode: "READY_TO_BUY", availability: "READY", readyQty: "2" }), choice: { qty: 3 } });
  assert.ok(few.issues.some((i) => i.key === "qty" && /doar 2/.test(i.message)));
  const quote = await simulateProductOrder({ draft: draft({ orderMode: "QUOTE_ONLY" }), choice: {} });
  assert.deepEqual([quote.canAddToCart, quote.quoteOnly], [false, true]);
});

test("stoc pe variante (produs salvat): combinația fără stoc e semnalată; doar citire", async () => {
  const saved = { id: "p1", stockScope: "VARIANT", isActive: true, isHidden: false, moderationStatus: "APPROVED", priceCents: 8950 };
  const r = await simulateProductOrder({
    saved,
    draft: draft({ orderMode: "OPTIONS", availability: "READY", customSchema: [] }),
    choice: { selectedOptions: { aroma: "lavanda", marime: "mica" } },
    db: readOnlyDb([]),
  });
  assert.equal(r.canAddToCart, false);
  assert.ok(r.issues.some((i) => /nu are stoc configurat|epuizată/.test(i.message)), JSON.stringify(r.issues));
  // produs public: fără nota „nu este încă public”
  assert.equal(r.notes.some((n) => /nu este încă public/.test(n)), false);
});

test("formularul: variantele contează doar în modul cu opțiuni (ca la salvare)", () => {
  const f = draftProductFields(draft({ orderMode: "READY_TO_BUY" }));
  assert.deepEqual([f.optionsSchema, f.customSchema, f.priceCents], [[], [], 8950]);
});
