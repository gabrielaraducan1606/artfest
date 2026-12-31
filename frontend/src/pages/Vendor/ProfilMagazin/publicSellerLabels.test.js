// Paginile publice nu afișează etichete care diferențiază furnizorii după
// statutul juridic, verificarea firmei sau conectarea la Stripe (decizie
// 31.12.2026). Declarația profesionist/neprofesionist rămâne (obligatorie).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

const FORBIDDEN = [
  /Business verificat/i,
  /Creator independent/i,
  /Creator verificat/i,
  /Magazin verificat/i,
  /Stripe/i,
];

function renderedText(source) {
  // Fără comentarii: verificăm doar ce poate ajunge pe pagină.
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

test("profilul public al magazinului nu afișează eticheta de categorie", () => {
  const src = renderedText(read("./components/StoreHero.jsx"));
  for (const re of FORBIDDEN) assert.doesNotMatch(src, re);
  assert.doesNotMatch(src, /sellerTypeLabel/);
  // Declarația profesionist/neprofesionist rămâne.
  assert.match(src, /traderStatusLabel/);
});

test("cardurile recomandate de pe prima pagină nu afișează etichete de verificare", () => {
  const src = renderedText(read("../../Home/FeaturedPicks/FeaturedPicks.jsx"));
  for (const re of FORBIDDEN) assert.doesNotMatch(src, re);
});
