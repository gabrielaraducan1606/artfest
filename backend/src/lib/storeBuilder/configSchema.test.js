// Rulare: node --test src/lib/storeBuilder/configSchema.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { TEMPLATES, createDefaultConfig, createSection, readableTextOn, switchTemplate } from "./catalog.js";
import { collectReferences, parseStoreConfig } from "./configSchema.js";

const withChange = (change) => {
  const config = createDefaultConfig("elegant");
  change(config);
  return parseStoreConfig(config);
};

test("configurația implicită a fiecărui șablon e validă, iar șabloanele diferă prin structură", () => {
  for (const key of Object.keys(TEMPLATES)) {
    const parsed = parseStoreConfig(createDefaultConfig(key));
    assert.equal(parsed.ok, true, `${key}: ${JSON.stringify(parsed.issues)}`);
  }
  const all = Object.values(TEMPLATES);
  for (const part of ["header", "hero", "products"]) {
    assert.equal(new Set(all.map((t) => t.layout[part])).size, all.length, part);
  }
  assert.equal(new Set(all.map((t) => t.sections.join())).size, all.length);
});

test("codul și cheile necunoscute sunt refuzate", () => {
  const bad = {
    "script în text": (c) => (c.footer.text = "<script>alert(1)</script>"),
    "tag cu spațiu": (c) => (c.sections[0].settings.title = "< img src=x onerror=alert(1)>"),
    "CSS prin culoare": (c) => (c.branding.primaryColor = "red;background:url(//x)"),
    "font liber": (c) => (c.branding.headingFont = "Comic; } body{display:none}"),
    "font din prototip": (c) => (c.branding.headingFont = "constructor"),
    "șablon necunoscut": (c) => (c.templateKey = "__proto__"),
    "cheie nouă": (c) => (c.customCss = "body{}"),
    "cheie nouă în secțiune": (c) => (c.sections[0].settings.html = "x"),
    "secțiune necunoscută": (c) => (c.sections[0].type = "html"),
    "imagine javascript:": (c) => (c.branding.logoUrl = "javascript:alert(1)"),
    "imagine http": (c) => (c.branding.logoUrl = "http://cdn.test/a.jpg"),
    "social javascript:": (c) => (c.social.instagram = "javascript:alert(1)"),
    "social pe alt domeniu": (c) => (c.social.instagram = "https://instagram.com.rau.ro/x"),
    "social cu utilizator în URL": (c) => (c.social.instagram = "https://instagram.com@rau.ro/x"),
    "caracter de control": (c) => (c.footer.text = "a\u0000b"),
    "pagină rezervată": (c) => c.pages.push({ id: "p1", slug: "checkout", title: "X", body: "", visible: true }),
    "meniu spre pagină inexistentă": (c) => c.navigation.push({ label: "X", target: { type: "page", ref: "p9" } }),
    "meniu spre URL": (c) => c.navigation.push({ label: "X", target: { type: "url", ref: "https://x.ro" } }),
    "secțiuni cu același id": (c) => c.sections.push(createSection("hero")),
    "prea multe secțiuni": (c) => (c.sections = Array.from({ length: 13 }, (_, i) => createSection("text", `t${i}`))),
  };
  for (const [name, change] of Object.entries(bad)) assert.equal(withChange(change).ok, false, name);
  for (const value of [null, undefined, [], "x", {}]) assert.equal(parseStoreConfig(value).ok, false);
});

test("textul obișnuit, diacriticele și linkurile corecte trec", () => {
  const parsed = withChange((c) => {
    c.footer.text = "Preț < 100 lei & livrare în țară ♥";
    c.social.instagram = "https://www.instagram.com/atelier";
    c.contact = { email: "atelier@example.test", phone: "+40 712 345 678" };
    c.pages.push({ id: "p1", slug: "cum-lucram", title: "Cum lucrăm", body: "Rând 1\n\nRând 2", visible: true });
    c.navigation.push({ label: "Cum lucrăm", target: { type: "page", ref: "p1" } });
  });
  assert.equal(parsed.ok, true, JSON.stringify(parsed.issues));
});

test("schimbarea șablonului păstrează ce a completat vânzătorul", () => {
  const start = createDefaultConfig("elegant");
  assert.deepEqual(switchTemplate(start, "creativ"), createDefaultConfig("creativ"));

  start.branding.primaryColor = "#112233";
  start.sections.find((s) => s.id === "about").settings.body = "Povestea noastră";
  start.sections.find((s) => s.id === "collections").settings.title = "Colecțiile mele";
  const next = switchTemplate(start, "minimalist");
  assert.equal(next.branding.primaryColor, "#112233");
  assert.equal(next.branding.headingFont, "modern");
  assert.equal(next.sections.find((s) => s.id === "about").settings.body, "Povestea noastră");
  const hidden = next.sections.find((s) => s.id === "collections");
  assert.deepEqual([hidden.visible, hidden.settings.title], [false, "Colecțiile mele"]);
  assert.equal(parseStoreConfig(next).ok, true);

  const reordered = createDefaultConfig("elegant");
  reordered.sections.reverse();
  assert.deepEqual(switchTemplate(reordered, "creativ").sections, reordered.sections);
});

test("referințele se adună din secțiuni, meniu, logo și SEO", () => {
  const c = createDefaultConfig("creativ");
  c.branding.logoUrl = "https://cdn.test/l.jpg";
  c.sections.find((s) => s.type === "featured_products").settings.productIds = ["p1"];
  c.sections.find((s) => s.type === "collections").settings.collectionIds = ["c1"];
  c.navigation.push({ label: "C", target: { type: "collection", ref: "c2" } });
  c.navigation[0].children = [{ label: "Cani", target: { type: "storeCategory", ref: "sc1" } }];
  assert.deepEqual(collectReferences(c), {
    productIds: ["p1"],
    collectionIds: ["c1", "c2"],
    storeCategoryIds: ["sc1"], // categoriile individuale din meniu / submeniu
    images: ["https://cdn.test/l.jpg"],
  });
});

test("textul peste culoarea aleasă rămâne lizibil", () => {
  assert.equal(readableTextOn("#000000"), "#ffffff");
  assert.equal(readableTextOn("#ffffff"), "#1a1a1a");
  assert.equal(readableTextOn("#fff1d6"), "#1a1a1a");
});

test("white-label: footer.hidePlatformCredit e opțional, doar boolean; configurațiile existente rămân valide", () => {
  const base = createDefaultConfig("elegant");
  assert.equal(parseStoreConfig(base).ok, true, "fără câmp (toate configurațiile salvate până acum)");
  for (const value of [true, false]) {
    assert.equal(parseStoreConfig({ ...base, footer: { ...base.footer, hidePlatformCredit: value } }).ok, true, String(value));
  }
  for (const value of ["true", 1, null]) {
    assert.equal(parseStoreConfig({ ...base, footer: { ...base.footer, hidePlatformCredit: value } }).ok, false, String(value));
  }
  // alegerea rămâne la schimbarea șablonului
  const chosen = { ...base, footer: { ...base.footer, hidePlatformCredit: true } };
  const other = Object.keys(TEMPLATES).find((k) => k !== base.templateKey);
  assert.equal(switchTemplate(chosen, other).footer.hidePlatformCredit, true);
});

test("seo.products: opțional, limite de text, fără dubluri; produsele intră la verificarea apartenenței", async () => {
  const { parseStoreConfig: parse, collectReferences: refs } = await import("./configSchema.js");
  const { createDefaultConfig: def } = await import("./catalog.js");
  const base = def();
  assert.equal(parse(base).ok, true, "configurațiile vechi (fără seo.products) rămân valide");
  const withProducts = { ...base, seo: { ...base.seo, products: [{ productId: "p1", title: "Titlu", description: "Desc" }] } };
  const ok = parse(withProducts);
  assert.equal(ok.ok, true);
  assert.ok(refs(ok.config).productIds.includes("p1"));
  assert.equal(parse({ ...base, seo: { ...base.seo, products: [{ productId: "p1", title: "x".repeat(71), description: "" }] } }).ok, false);
  assert.equal(parse({ ...base, seo: { ...base.seo, products: [{ productId: "p1", title: "", description: "" }, { productId: "p1", title: "", description: "" }] } }).ok, false);
  assert.equal(parse({ ...base, seo: { ...base.seo, products: [{ productId: "p1", title: "<b>x</b>", description: "" }] } }).ok, false);
});
