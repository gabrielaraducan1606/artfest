import { test } from "node:test";
import assert from "node:assert/strict";
import { choiceAvailable, initialGroupAnswers, maxQtyFor, missingSelections, priceRangeCents, purchaseFields, variantsComplete } from "./productPurchaseLogic.js";

const product = {
  id: "p",
  priceCents: 5000,
  optionsSchema: [
    { key: "culoare", label: "Culoare", options: ["rosu", { value: "verde", priceDeltaCents: 1000 }, { value: "gri", disabled: true }] },
    { key: "ambalaj", label: "Ambalaj", required: false, options: ["cutie"] },
  ],
  customSchema: [
    { key: "nume", label: "Nume", type: "text", required: true },
    { key: "poza", label: "Poză", type: "file" },
  ],
  repeatedGroups: [],
  purchase: { canAddToCart: true, maxQty: 4, priceRange: { minCents: 4500, maxCents: 5400 }, variantStock: null },
};

test("câmpurile: variante (fără cele dezactivate), personalizare, grupuri", () => {
  const f = purchaseFields(product);
  assert.deepEqual(f.variants.map((v) => [v.key, v.required, v.choices.map((c) => c.value)]), [["culoare", true, ["rosu", "verde"]], ["ambalaj", false, ["cutie"]]]);
  assert.deepEqual(f.custom.map((c) => [c.key, c.type, c.required]), [["nume", "text", true], ["poza", "file", false]]);
  assert.deepEqual(f.groups, []);
});

test("ce lipsește înainte de adăugare: variante și personalizare obligatorii", () => {
  const f = purchaseFields(product);
  assert.deepEqual(missingSelections(f, {}).map((e) => e.key), ["variant:culoare", "custom:nume"]);
  assert.deepEqual(missingSelections(f, { selectedOptions: { culoare: "rosu" }, customAnswers: { nume: "  " } }).map((e) => e.key), ["custom:nume"]);
  assert.deepEqual(missingSelections(f, { selectedOptions: { culoare: "rosu" }, customAnswers: { nume: "Ana" } }), []);
  assert.equal(variantsComplete(f, { culoare: "verde" }), true);
  assert.equal(variantsComplete(f, { ambalaj: "cutie" }), false);
});

test("grup repetat: membrii inițiali = minimul; câmpurile obligatorii per membru", () => {
  const p = {
    ...product,
    optionsSchema: [{ key: "culoare", label: "Culoare", options: ["alb", "albastru"] }],
    customSchema: [],
    repeatedGroups: [{ key: "items", itemLabel: "Membru", minItems: 2, maxItems: 4, fields: [{ key: "culoare", source: "option" }, { key: "nume", label: "Nume", required: true }] }],
  };
  const f = purchaseFields(p);
  assert.deepEqual(f.variants, [], "varianta din grup se alege pentru fiecare membru");
  assert.deepEqual(f.groups[0].fields.map((x) => [x.key, x.kind]), [["culoare", "variant"], ["nume", "custom"]]);
  assert.deepEqual(initialGroupAnswers(f), { items: [{}, {}] });
  assert.deepEqual(missingSelections(f, { repeatedGroupAnswers: { items: [{ culoare: "alb", nume: "Ana" }, { culoare: "alb" }] } }).map((e) => e.key), ["group:items:1:nume"]);
});

test("stocul: pe produs sau pe combinația aleasă (de la server); valorile fără stoc sunt dezactivate", () => {
  assert.equal(maxQtyFor(product, {}), 4);
  assert.equal(maxQtyFor({ ...product, purchase: { canAddToCart: false } }, {}), 0);
  const stocked = {
    ...product,
    optionsSchema: [
      { key: "marime", label: "Mărime", stockAxis: true, options: ["S", "M"] },
      { key: "ambalaj", label: "Ambalaj", required: false, options: ["cutie"] },
    ],
    purchase: {
      canAddToCart: true,
      maxQty: 99,
      variantStock: [
        { combinationKey: JSON.stringify({ marime: "S" }), available: true, maxQty: 2 },
        { combinationKey: JSON.stringify({ marime: "M" }), available: false, maxQty: 0 },
      ],
    },
  };
  assert.equal(maxQtyFor(stocked, {}), null, "combinația încă nealeasă");
  assert.equal(maxQtyFor(stocked, { marime: "S", ambalaj: "cutie" }), 2);
  assert.equal(maxQtyFor(stocked, { marime: "M" }), 0);
  assert.deepEqual(["S", "M"].map((v) => choiceAvailable(stocked, {}, "marime", v)), [true, false]);
  assert.equal(choiceAvailable(stocked, { marime: "M" }, "ambalaj", "cutie"), true, "opțiunile fără stoc nu se blochează");
  assert.equal(choiceAvailable(product, {}, "culoare", "rosu"), true);
});

test("intervalul de preț vine de pe server", () => {
  assert.deepEqual(priceRangeCents(product), { min: 4500, max: 5400, varies: true });
  assert.equal(priceRangeCents({}), null);
});
