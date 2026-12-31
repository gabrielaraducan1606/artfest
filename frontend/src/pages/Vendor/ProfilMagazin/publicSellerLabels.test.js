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
});

test("antetul profilului nu are insignă de statut (nici profesionist, nici neprofesionist)", () => {
  const hero = renderedText(read("./components/StoreHero.jsx"));
  assert.doesNotMatch(hero, /traderStatus/);
  assert.doesNotMatch(hero, /sellerTypeBadge/);
  assert.doesNotMatch(hero, /neprofesionist|Profesionist\/comerciant/i);
  // Sub nume rămâne descrierea magazinului.
  assert.match(hero, /\{shortText\}/);

  const css = read("./ProfilMagazin.module.css");
  assert.doesNotMatch(css, /\.sellerTypeBadge\b/);
});

test("declarația juridică rămâne în „Informații despre comerciant”, ca text", () => {
  const section = renderedText(read("./components/TraderInfoSection.jsx"));
  assert.match(section, /Informații despre comerciant/);
  assert.match(section, /getTraderStatusLabel/);
  assert.match(section, /NON_PROFESSIONAL_WARNING/);
  assert.doesNotMatch(section, /Badge/);

  const sections = renderedText(read("./components/StoreSections.jsx"));
  const info = sections.slice(sections.indexOf('id="informatii"'));
  assert.match(info.slice(0, 400), /<TraderInfoSection/);

  const page = read("./ProfilMagazin.jsx");
  const sectionsCall = page.slice(page.indexOf("<StoreSections"));
  assert.match(sectionsCall.slice(0, 1200), /traderStatus=\{sellerData\?\.traderStatus\}/);
});

test("checkout păstrează declarația înainte de plasarea comenzii", () => {
  const checkout = read("../../Checkout/Checkout.jsx");
  assert.match(checkout, /<TraderStatusNotice/);
});

test("cardurile recomandate de pe prima pagină nu afișează etichete de verificare", () => {
  const src = renderedText(read("../../Home/FeaturedPicks/FeaturedPicks.jsx"));
  for (const re of FORBIDDEN) assert.doesNotMatch(src, re);
});
