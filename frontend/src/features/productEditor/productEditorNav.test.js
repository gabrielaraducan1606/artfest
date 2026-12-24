// Editorul de produs comun: rezumatul previzualizării, verificarea pe grupuri, ținte „Corectează”.
// Rulare: node --test src/features/productEditor/productEditorNav.test.js
import { test } from "node:test";
import assert from "node:assert/strict";

import { anchorsForTarget, isSellTarget, previewSummary, readinessGroups, revealElement } from "./productEditorNav.js";
import { isTextEntry } from "./useEditorGuards.js";
import { checkProductForPublish } from "../../utils/productPublishCheck.js";

test("previzualizare: produs în stoc, cu preț și cantitate", () => {
  const summary = previewSummary({ title: " Cană ", price: "45", orderMode: "READY_TO_BUY", readyQty: 3, images: ["a.jpg", "b.jpg"] });
  assert.equal(summary.title, "Cană");
  assert.equal(summary.priceText, "45 lei");
  assert.equal(summary.availabilityText, "În stoc: 3 buc.");
  assert.equal(summary.mainImage, "a.jpg");
  assert.equal(summary.imageCount, 2);
  assert.equal(summary.configText, "");
});

test("previzualizare: realizat la comandă, cu variante și personalizare -> „de la”", () => {
  const summary = previewSummary({
    price: "120.5",
    orderMode: "OPTIONS",
    leadTimeDays: 7,
    optionsSchema: { fields: [{ key: "marime" }] },
    customSchema: [{ key: "nume" }, { key: "data" }],
  });
  assert.match(summary.priceText, /^de la 120,5/);
  assert.equal(summary.availabilityText, "Realizat la comandă în 7 zile");
  assert.equal(summary.configText, "1 variantă · 2 câmpuri de personalizare");
});

test("previzualizare: ofertă, stoc 0, statusurile Admin și formularul gol", () => {
  assert.equal(previewSummary({ orderMode: "QUOTE_ONLY" }).priceText, "Preț la cerere (ofertă)");
  assert.equal(previewSummary({ orderMode: "READY_TO_BUY", readyQty: 0, price: 10 }).availabilityText, "Stoc epuizat");
  assert.equal(previewSummary({ orderMode: "READY_TO_BUY", availability: "SOLD_OUT" }).availabilityText, "Epuizat");
  assert.equal(previewSummary({ orderMode: "DIRECT", availability: "PREORDER" }).availabilityText, "Precomandă");
  const empty = previewSummary();
  assert.equal(empty.priceText, "Preț necompletat");
  assert.equal(empty.mainImage, null);
});

test("verificare: regulile salvării primele, fără dubluri; recomandările separat", () => {
  const check = {
    errors: [{ code: "PRICE", message: "Adaugă prețul." }, { code: "X", message: "Altceva" }],
    recommendations: [{ code: "DESC", message: "Descriere mai lungă" }],
  };
  const groups = readinessGroups(check, [{ code: "PRICE", message: "dublură" }, { code: "PHOTO", message: "Fotografie" }]);
  assert.deepEqual(groups.errors.map((item) => item.code), ["PRICE", "PHOTO", "X"]);
  assert.equal(groups.recommendations.length, 1);
  assert.deepEqual(readinessGroups(null), { errors: [], recommendations: [] });
});

test("verificare reală: variantă fără valori = eroare care duce la secțiunea vânzării", () => {
  const check = checkProductForPublish(
    {
      title: "Tricou brodat",
      description: "Tricou brodat manual, bumbac.",
      category: "altele",
      images: ["a.jpg"],
      price: "80",
      orderMode: "OPTIONS",
      leadTimeDays: 5,
      optionsSchema: { fields: [{ key: "marime", label: "Mărime", type: "select", required: true, options: [] }] },
    },
    { isNewProduct: false }
  );
  const groups = readinessGroups(check);
  const variantIssue = groups.errors.find((item) => isSellTarget(item.target));
  assert.ok(variantIssue, "o problemă de configurare trebuie să ducă la secțiunea vânzării");
  assert.ok(anchorsForTarget(variantIssue.target, { stepFallbacks: { customization: "sle-sell" } }).includes("sle-sell"));
});

test("ținte: aliasurile formularului înaintea ancorelor vechi, apoi rezerva pe pas", () => {
  const ids = anchorsForTarget(
    { step: "details", anchors: ["product-title"] },
    { aliases: { "product-title": "sle-title" }, stepFallbacks: { details: "sle-general" } }
  );
  assert.deepEqual(ids, ["sle-title", "product-title", "sle-general"]);
  assert.deepEqual(anchorsForTarget(null), []);
  assert.equal(isSellTarget({ step: "customization" }), true);
  assert.equal(isSellTarget({ step: "details" }), false);
});

test("revealElement: deschide secțiunile închise, derulează și pune focus pe câmp", () => {
  const calls = [];
  const details = { tagName: "DETAILS", open: false, parentElement: null };
  const input = { focus: () => calls.push("focus") };
  const element = {
    tagName: "DIV",
    parentElement: details,
    scrollIntoView: () => calls.push("scroll"),
    matches: () => false,
    querySelector: () => input,
  };
  const doc = { getElementById: (id) => (id === "gasit" ? element : null) };
  assert.equal(revealElement(["lipsa", "gasit"], doc), true);
  assert.equal(details.open, true);
  assert.deepEqual(calls, ["scroll", "focus"]);
  assert.equal(revealElement(["lipsa"], doc), false);
});

test("tastatura pe telefon: doar câmpurile de text o deschid", () => {
  assert.equal(isTextEntry({ tagName: "TEXTAREA" }), true);
  assert.equal(isTextEntry({ tagName: "INPUT", type: "number" }), true);
  assert.equal(isTextEntry({ tagName: "INPUT", type: "checkbox" }), false);
  assert.equal(isTextEntry({ tagName: "BUTTON" }), false);
  assert.equal(isTextEntry(null), false);
});
