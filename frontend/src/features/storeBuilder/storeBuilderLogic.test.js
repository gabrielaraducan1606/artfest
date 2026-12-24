// Rulare: node --test src/features/storeBuilder/storeBuilderLogic.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createDefaultConfig, switchTemplate, TEMPLATES } from "../../../../backend/src/lib/storeBuilder/catalog.js";
import { parseStoreConfig } from "../../../../backend/src/lib/storeBuilder/configSchema.js";
import { resolveStoreBuilderEnabled } from "../../config/features.js";
import { VENDOR_NAV_SECTIONS, VENDOR_STORE_BUILDER_URL, ownerStoreLinks, publicSiteUrl, storeBuilderUrl, storeClientViewUrl, storeSitePreviewUrl } from "../../config/vendorNavigation.js";
import {
  DOMAIN_OPTIONS,
  SECTION_FIELDS,
  availabilityLabel,
  buildStorefront,
  isSoldOut,
  moveSection,
  productOldPriceLabel,
  productPriceLabel,
  publishNotice,
  siteStatusLabel,
  updateSection,
} from "./storeBuilderLogic.js";

const store = { name: "Atelier", logoUrl: "l.jpg", coverUrl: "c.jpg", shortDescription: "Scurt", about: "Poveste" };

test("oprit implicit (producție / teste): fără meniu; pornit implicit doar în Vite dev; ruta are rewrite în vercel.json", () => {
  for (const v of [undefined, "", "0", "da"]) assert.equal(resolveStoreBuilderEnabled({ VITE_STORE_BUILDER_ENABLED: v }), false);
  assert.equal(resolveStoreBuilderEnabled({ VITE_STORE_BUILDER_ENABLED: "1" }), true);
  // build de producție: nesetat => oprit; serverul de dezvoltare Vite: nesetat => pornit; oprirea explicită contează mereu
  assert.equal(resolveStoreBuilderEnabled({ DEV: false, PROD: true, VITE_STORE_BUILDER_ENABLED: "" }), false);
  assert.equal(resolveStoreBuilderEnabled({ DEV: true, PROD: false, VITE_STORE_BUILDER_ENABLED: "" }), true);
  assert.equal(resolveStoreBuilderEnabled({ DEV: true, PROD: false }), true);
  for (const v of ["false", "0"]) assert.equal(resolveStoreBuilderEnabled({ DEV: true, PROD: false, VITE_STORE_BUILDER_ENABLED: v }), false);
  assert.equal(VENDOR_NAV_SECTIONS.some((s) => s.items.some((i) => i.to === VENDOR_STORE_BUILDER_URL)), false);
  const { rewrites } = JSON.parse(fs.readFileSync(new URL("../../../vercel.json", import.meta.url), "utf8"));
  assert.ok(rewrites.some((r) => r.source === VENDOR_STORE_BUILDER_URL && r.destination === "/index.html"));
});

test("ambele opțiuni de domeniu se pot alege (domeniul existent se trimite din panou)", () => {
  assert.deepEqual(DOMAIN_OPTIONS.map((o) => [o.key, o.available]), [["new", true], ["existing", true]]);
});

test("starea și mesajul de publicare", () => {
  assert.equal(siteStatusLabel(null), "Neconfigurat");
  assert.equal(siteStatusLabel({ status: "UNPUBLISHED" }), "Ciornă");
  assert.match(siteStatusLabel({ status: "PUBLISHED", hasUnpublishedChanges: true }), /nepublicate/);
  assert.equal(publishNotice({ canPublish: true }), null);
  assert.match(publishNotice({ canPublish: true, publishTestMode: true }), /Mod test local/);
  assert.match(publishNotice({ canPublish: false, publishBlockedReason: "plan_required" }), /gratuit.*Pro sau Business/);
  assert.doesNotMatch(publishNotice({ canPublish: false, publishBlockedReason: "not_launched" }), /abonament/);
});

test("editarea secțiunilor păstrează o configurație validă și nu modifică originalul", () => {
  const config = createDefaultConfig("creativ");
  const copy = structuredClone(config);
  let next = moveSection(config, "about", -1);
  next = updateSection(next, "hero", { settings: { title: "Bun venit" } });
  next = updateSection(next, "contact", { visible: false });
  assert.deepEqual(config, copy);
  assert.equal(next.sections.find((s) => s.id === "hero").settings.buttonLabel, "Vezi produsele");
  assert.equal(parseStoreConfig(next).ok, true);
  assert.equal(moveSection(config, "hero", -1), config);
});

test("limitele din formular se potrivesc cu cele de pe server", () => {
  for (const key of Object.keys(TEMPLATES)) {
    for (const section of createDefaultConfig(key).sections) {
      for (const f of SECTION_FIELDS[section.type]) {
        const accepts = (n) =>
          parseStoreConfig(updateSection(createDefaultConfig(key), section.id, { settings: { [f.key]: "a".repeat(n) } })).ok;
        assert.deepEqual([accepts(f.max), accepts(f.max + 1)], [true, false], `${section.type}.${f.key}`);
      }
    }
  }
});

test("magazinul desenat preia datele Artfest lipsă și omite referințele dispărute", () => {
  let config = createDefaultConfig("elegant");
  const products = [{ id: "p1" }, { id: "p2" }];
  let model = buildStorefront({ config, store, products, content: {} });
  const section = (type) => model.sections.find((s) => s.type === type);
  assert.deepEqual(
    [model.name, model.logoUrl, section("hero").imageUrl, section("about").body],
    ["Atelier", "l.jpg", "c.jpg", "Poveste"]
  );

  config = updateSection(config, "featured_products", { settings: { mode: "selected", productIds: ["sters", "p2"] } });
  config = updateSection(config, "contact", { visible: false });
  model = buildStorefront({ config, store, products, content: {} });
  assert.deepEqual(section("featured_products").items.map((p) => p.id), ["p2"]);
  assert.equal(section("contact"), undefined);
});

test("secțiunea „Categorii”: DOAR categoriile individuale ale magazinului, niciodată taxonomia Artfest", () => {
  const config = createDefaultConfig("creativ"); // șablonul are secțiunea „Categorii”
  const artfest = { categories: [{ key: "flori_plusate", label: "Flori plușate", count: 9 }] };
  const categoriesOf = (model) => model.sections.find((x) => x.type === "categories").items;

  // fără categorii individuale: nimic din taxonomia Artfest, chiar dacă vine (vechi) în content
  assert.deepEqual(categoriesOf(buildStorefront({ config, store, content: artfest })), []);
  assert.deepEqual(categoriesOf(buildStorefront({ config, store, content: artfest, storeCategories: [] })), []);

  const storeCategories = [
    { id: "c1", name: "Bijuterii", slug: "bijuterii", description: "Lucrate manual", imageUrl: "b.jpg", productCount: 3, children: [{ id: "c2", name: "Cercei", slug: "cercei", children: [] }] },
    { id: "c3", name: "Căni", slug: "cani", productCount: 0, children: [] },
  ];
  const items = categoriesOf(buildStorefront({ config, store, content: artfest, storeCategories }));
  assert.deepEqual(items.map((i) => i.label), ["Bijuterii", "Căni"], "ordinea furnizorului, doar categoriile principale");
  assert.deepEqual(items[0], { id: "c1", label: "Bijuterii", description: "Lucrate manual", imageUrl: "b.jpg", count: 3, target: { type: "storeCategory", ref: "c1" } });
  assert.equal(items.some((i) => /Flori/.test(i.label)), false);
});

test("subsolul: „Creat cu Artfest” implicit; ascunsă când serverul o cere (plan plătit)", () => {
  const config = createDefaultConfig("elegant");
  assert.equal(buildStorefront({ config, store }).platformCredit, true);
  assert.equal(buildStorefront({ config, store, platformCredit: undefined }).platformCredit, true);
  assert.equal(buildStorefront({ config, store, platformCredit: false }).platformCredit, false);
  assert.deepEqual(buildStorefront({ config: { ...config, contact: { email: "a@b.ro", phone: "07" } }, store }).contact, { email: "a@b.ro", phone: "07" });
});

test("stocul epuizat, ca în marketplace", () => {
  assert.equal(isSoldOut({ availability: "READY", readyQty: 0 }), true);
  assert.equal(isSoldOut({ availability: "SOLD_OUT", readyQty: 5 }), true);
  for (const p of [
    { availability: "READY", readyQty: 2 },
    { availability: "READY", readyQty: null },
    { availability: "MADE_TO_ORDER", readyQty: 0 },
  ]) assert.equal(isSoldOut(p), false);
});

test("prețurile: normal, la ofertă, lipsă", () => {
  assert.match(productPriceLabel({ price: 99.5 }), /99,50/);
  assert.equal(productPriceLabel({ orderMode: "QUOTE_ONLY", price: 0, priceCents: 0 }), "La cerere");
  assert.match(productPriceLabel({ orderMode: "QUOTE_ONLY", priceCents: 5000 }), /De la/);
  assert.equal(productPriceLabel({}), "");
});

test("previzualizarea pe Basic arată meniul standard (ca publicul); configurația salvată rămâne", async () => {
  const { previewConfig } = await import("./storeBuilderLogic.js");
  const { createDefaultConfig } = await import("../../../../backend/src/lib/storeBuilder/catalog.js");
  const config = createDefaultConfig("elegant");
  config.navigation = [
    ...config.navigation,
    { label: "Căni", target: { type: "storeCategory", ref: "c1" }, children: [{ label: "Mari", target: { type: "storeCategory", ref: "c2" } }] },
  ];
  const basic = previewConfig(config, false);
  assert.deepEqual(basic.navigation, createDefaultConfig("elegant").navigation);
  assert.equal(config.navigation.length, basic.navigation.length + 1, "originalul nu e modificat");
  assert.equal(previewConfig(config, true), config);
});

test("previzualizarea Pro: fără elementele spre categorii ascunse / șterse (ca publicul)", async () => {
  const { previewConfig } = await import("./storeBuilderLogic.js");
  const { createDefaultConfig } = await import("../../../../backend/src/lib/storeBuilder/catalog.js");
  const config = createDefaultConfig("elegant");
  config.navigation = [
    ...config.navigation,
    { label: "Căni", target: { type: "storeCategory", ref: "c1" }, children: [{ label: "Șters", target: { type: "storeCategory", ref: "gone" } }] },
    { label: "Ascunsă", target: { type: "storeCategory", ref: "hidden" } },
  ];
  const visible = [{ id: "c1", children: [] }];
  const shown = previewConfig(config, true, visible).navigation;
  assert.equal(shown.length, config.navigation.length - 1);
  assert.deepEqual(shown.at(-1), { label: "Căni", target: { type: "storeCategory", ref: "c1" } });
  assert.equal(config.navigation.length, shown.length + 1, "configurația nu se modifică");
  assert.equal(previewConfig(config, true, null), config, "categoriile încă neîncărcate: meniul rămâne");
});

test("Store Builder deschis direct pe magazin + previzualizarea privată „cum vede clientul”", () => {
  assert.equal(storeBuilderUrl(""), VENDOR_STORE_BUILDER_URL);
  assert.equal(storeBuilderUrl("s 1"), "/vendor/store-builder?magazin=s+1");
  assert.equal(storeSitePreviewUrl("s1"), "/vendor/store-builder/site/s1");
  assert.equal(storeSitePreviewUrl("a/b"), "/vendor/store-builder/site/a%2Fb");
  assert.equal(storeSitePreviewUrl(""), VENDOR_STORE_BUILDER_URL);
  assert.equal(storeClientViewUrl("/magazin/atelier-a"), "/magazin/atelier-a?vedere=client");
});

test("profilul administrat: profil Artfest / previzualizare privată / site public / Store Builder, separate", () => {
  const pathname = "/magazin/atelier-a";
  const base = { pathname, serviceId: "s1", storeBuilderEnabled: true };
  for (const status of ["ELIGIBLE", null, undefined]) {
    const links = ownerStoreLinks({ ...base, marketplaceStatus: status });
    assert.equal(links.marketplaceProfile, "/magazin/atelier-a?vedere=client");
    assert.equal(links.sitePreview, "/vendor/store-builder/site/s1");
    assert.equal(links.storeBuilder, "/vendor/store-builder?magazin=s1");
    assert.equal(links.publicSite, null, "fără domeniu publicat: fără „Accesează site-ul public”");
  }
  for (const status of ["INDEPENDENT_ONLY", "PENDING_REVIEW"]) {
    const links = ownerStoreLinks({ ...base, marketplaceStatus: status });
    assert.equal(links.marketplaceProfile, null, `${status}: nu apare în marketplace => fără „Vezi profilul pe Artfest”`);
    assert.equal(links.inMarketplace, false);
    assert.equal(links.sitePreview, "/vendor/store-builder/site/s1");
  }
  const live = ownerStoreLinks({ ...base, marketplaceStatus: "ELIGIBLE", publicSite: { hostname: "atelier.ro", simulated: false } });
  assert.equal(live.publicSite, "https://atelier.ro/");
  const off = ownerStoreLinks({ ...base, storeBuilderEnabled: false, marketplaceStatus: "INDEPENDENT_ONLY", publicSite: { hostname: "atelier.ro" } });
  assert.deepEqual([off.sitePreview, off.publicSite, off.storeBuilder, off.marketplaceProfile], [null, null, null, null]);
});

test("„Accesează site-ul public”: domeniu real -> https; domeniu SIMULAT doar local (*.localhost), niciodată în producție", () => {
  assert.equal(publicSiteUrl({ hostname: "Atelier.ro", simulated: false }), "https://atelier.ro/");
  assert.equal(publicSiteUrl({ hostname: "atelier-a-test.ro", simulated: true }, { dev: true, port: "5173" }), "http://atelier-a-test.ro.localhost:5173/");
  assert.equal(publicSiteUrl({ hostname: "atelier-a-test.ro", simulated: true }, { dev: false }), null);
  for (const bad of [null, {}, { hostname: "x" }, { hostname: "evil.ro/../x" }, { hostname: "a b.ro" }, { hostname: "javascript:alert(1)" }]) {
    assert.equal(publicSiteUrl(bad), null);
  }
});

test("schimbarea șablonului păstrează meniul (inclusiv categoriile) și restul configurației", () => {
  const keys = Object.keys(TEMPLATES);
  const navigation = [
    { label: "Căni", target: { type: "storeCategory", ref: "c1" }, children: [{ label: "Pictate", target: { type: "storeCategory", ref: "c2" } }] },
  ];
  let config = { ...createDefaultConfig(keys[0]), navigation };
  for (const key of [...keys.slice(1), keys[0]]) {
    config = switchTemplate(config, key);
    assert.equal(config.templateKey, key);
    assert.deepEqual(config.navigation, navigation);
  }
});

test("site complet: prețul tăiat apare doar când serverul a aplicat o reducere; disponibilitatea", () => {
  const base = { price: 80, originalPrice: 100, currency: "RON" };
  assert.equal(productOldPriceLabel({ ...base, hasDiscount: false }), "");
  assert.match(productOldPriceLabel({ ...base, hasDiscount: true }), /100/);
  assert.equal(productOldPriceLabel({ ...base, hasDiscount: true, originalPrice: 80 }), "", "fără reducere reală: nimic tăiat");
  assert.equal(productOldPriceLabel({ ...base, hasDiscount: true, orderMode: "QUOTE_ONLY" }), "");

  assert.equal(availabilityLabel({ availability: "SOLD_OUT" }), "Epuizat");
  assert.equal(availabilityLabel({ availability: "READY", readyQty: 0 }), "Epuizat");
  assert.equal(availabilityLabel({ availability: "READY", readyQty: 3 }), "În stoc");
  assert.equal(availabilityLabel({ availability: "MADE_TO_ORDER", leadTimeDays: 5 }), "Realizat la comandă (aproximativ 5 zile)");
  assert.equal(availabilityLabel({ availability: "PREORDER" }), "Precomandă");
  assert.equal(availabilityLabel({ orderMode: "QUOTE_ONLY", availability: "READY" }), "Preț și termen stabilite la cerere");
});

test("previzualizarea completă are rewrite + noindex în vercel.json; App o servește în afara barei marketplace", () => {
  const vercel = JSON.parse(fs.readFileSync(new URL("../../../vercel.json", import.meta.url), "utf8"));
  assert.ok(vercel.rewrites.some((r) => r.source === "/vendor/store-builder/site/:path*" && r.destination === "/index.html"));
  const header = vercel.headers.find((h) => h.source === "/vendor/store-builder/:path*");
  assert.ok(header?.headers.some((h) => h.key === "X-Robots-Tag" && /noindex/.test(h.value)));
  const app = fs.readFileSync(new URL("../../App.jsx", import.meta.url), "utf8");
  const route = app.indexOf('path="/vendor/store-builder/site/:serviceId/*"');
  assert.ok(route > 0 && route < app.indexOf("<AppLayout />"), "ruta e înaintea layoutului marketplace (fără antet Artfest)");
  assert.match(app.slice(route, route + 300), /<RequireVendor>/);
});

test("mențiunea în editor: doar dreptul planului decide; alegerea veche din configurație nu mai contează", async () => {
  const { showsPlatformCredit, withPlatformCreditHidden } = await import("./storeBuilderLogic.js");
  const config = { footer: { text: "x" } };
  const hidden = withPlatformCreditHidden(config, true);
  assert.deepEqual(hidden.footer, { text: "x", hidePlatformCredit: true });
  assert.deepEqual(config.footer, { text: "x" }, "configurația primită nu e modificată");
  assert.deepEqual(withPlatformCreditHidden(hidden, false).footer, { text: "x" });
  assert.equal(showsPlatformCredit(true, hidden), false);
  assert.equal(showsPlatformCredit(true, config), false, "plan plătit: fără mențiune, fără alegere");
  assert.equal(showsPlatformCredit(false, hidden), true);
  assert.equal(showsPlatformCredit(undefined, config), true);
});
