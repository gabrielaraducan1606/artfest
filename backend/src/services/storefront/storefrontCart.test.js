// Coșul magazinului independent: validarea pe server a liniilor din browser (fără scrieri).
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateStorefrontCart, validateCustomization, MAX_STOREFRONT_CART_LINES } from "./storefrontCart.js";
import { productPurchaseInfo } from "./storefrontCatalog.js";

const SERVICE = { id: "s1", vendorId: "v1" };

const base = (over = {}) => ({
  id: "p",
  serviceId: "s1",
  title: "Produs",
  images: ["https://img/p.jpg"],
  priceCents: 5000,
  currency: "RON",
  orderMode: "DIRECT",
  availability: "READY",
  readyQty: null,
  stockScope: "PRODUCT",
  variantPoolQty: null,
  optionsSchema: [],
  customSchema: [],
  repeatedGroups: [],
  leadTimeDays: null,
  isActive: true,
  isHidden: false,
  moderationStatus: "APPROVED",
  category: null,
  styleTags: [],
  occasionTags: [],
  acceptsCustom: false,
  ...over,
});

const PRODUCTS = [
  base({ id: "simplu", readyQty: 3 }),
  base({ id: "altMagazin", serviceId: "s2" }),
  base({ id: "ascuns", isHidden: true }),
  base({ id: "neaprobat", moderationStatus: "PENDING" }),
  base({ id: "oferta", orderMode: "QUOTE_ONLY", availability: "MADE_TO_ORDER" }),
  base({ id: "epuizat", availability: "SOLD_OUT", readyQty: 0 }),
  base({ id: "comanda", availability: "MADE_TO_ORDER", leadTimeDays: 5 }),
  base({
    id: "variante",
    availability: "MADE_TO_ORDER",
    optionsSchema: [
      { key: "culoare", label: "Culoare", options: ["rosu", { value: "verde", priceDeltaCents: 1000 }] },
      { key: "ambalaj", label: "Ambalaj", required: false, options: ["cutie"] },
    ],
    customSchema: [
      { key: "nume", label: "Nume", type: "text", required: true },
      { key: "poza", label: "Poză", type: "file" },
    ],
  }),
  base({
    id: "stocVariante",
    stockScope: "VARIANT",
    readyQty: 3,
    optionsSchema: [{ key: "marime", label: "Mărime", stockAxis: true, options: ["S", "M"] }],
  }),
];

const VARIANTS = [
  { id: "vS", productId: "stocVariante", combinationKey: JSON.stringify({ marime: "S" }), selections: { marime: "S" }, stockMode: "OWN", stockQty: 2, availability: null, isActive: true },
  { id: "vM", productId: "stocVariante", combinationKey: JSON.stringify({ marime: "M" }), selections: { marime: "M" }, stockMode: "OWN", stockQty: 0, availability: null, isActive: true },
];

/** Doar citiri: orice scriere ar arunca (proprietăți inexistente). */
function fakeDb({ products = PRODUCTS, variants = VARIANTS } = {}) {
  const calls = [];
  const matches = (p, where) =>
    p.serviceId === where.serviceId &&
    p.isActive === where.isActive &&
    p.isHidden === where.isHidden &&
    p.moderationStatus === where.moderationStatus &&
    (!where.id?.in || where.id.in.includes(p.id));
  return {
    calls,
    product: { findMany: async ({ where }) => (calls.push("product.findMany"), products.filter((p) => matches(p, where)).map((p) => structuredClone(p))) },
    productVariant: { findMany: async ({ where }) => (calls.push("productVariant.findMany"), variants.filter((v) => v.productId === where.productId)) },
  };
}

// reduceri: una finanțată de furnizor și declarată pentru domeniul propriu, una doar pentru marketplace
const PROMOS = {
  variante: [
    { active: true, source: "VENDOR_COLLECTION", label: "Reducere magazin", fundingSource: "VENDOR", totalDiscountPercent: 10, vendorDiscountPercent: 10, platformDiscountPercent: 0, channels: ["OWN_STORE"] },
    { active: true, source: "HOMEPAGE", label: "Produsul zilei", fundingSource: "PLATFORM", totalDiscountPercent: 30, vendorDiscountPercent: 0, platformDiscountPercent: 30 },
  ],
  simplu: [{ active: true, source: "VENDOR_COLLECTION", label: "Doar marketplace", fundingSource: "VENDOR", totalDiscountPercent: 20, vendorDiscountPercent: 20, platformDiscountPercent: 0 }],
};
const loadCandidates = async (products) => new Map(products.map((p) => [p.id, PROMOS[p.id] || []]));

const run = (lines, db = fakeDb()) => validateStorefrontCart({ service: SERVICE, lines, db, loadCandidates });

test("doar produsele publice ale ACESTUI magazin; restul: indisponibil, fără detalii", async () => {
  const cart = await run(["altMagazin", "ascuns", "neaprobat", "inexistent"].map((productId) => ({ productId, qty: 1 })));
  assert.deepEqual(cart.lines.map((l) => [l.productId, l.status, l.product]), [
    ["altMagazin", "unavailable", null],
    ["ascuns", "unavailable", null],
    ["neaprobat", "unavailable", null],
    ["inexistent", "unavailable", null],
  ]);
  assert.match(cart.lines[0].messages[0], /nu mai este disponibil în acest magazin/);
  assert.deepEqual([cart.summary.totalCents, cart.ready], [0, false]);
});

test("cerere de ofertă și produs epuizat nu se pot cumpăra; realizat la comandă da", async () => {
  const cart = await run([{ productId: "oferta" }, { productId: "epuizat" }, { productId: "comanda", qty: 2 }]);
  assert.deepEqual(cart.lines.map((l) => [l.productId, l.status, l.reason ?? null]), [
    ["oferta", "unavailable", "quote_only"],
    ["epuizat", "unavailable", "sold_out"],
    ["comanda", "ok", null],
  ]);
  assert.deepEqual([cart.lines[2].maxQty, cart.lines[2].lineTotalCents, cart.lines[2].product.leadTimeDays], [99, 10000, 5]);
});

test("varianta schimbă prețul; se aplică DOAR reducerea furnizorului declarată pentru domeniul propriu", async () => {
  const cart = await run([
    { productId: "variante", qty: 2, selectedOptions: { culoare: "verde" }, customAnswers: { nume: "Ana", strain: "x" } },
    { productId: "simplu", qty: 1 },
  ]);
  const [v, s] = cart.lines;
  assert.equal(v.status, "ok", v.messages.join());
  // 50 + 10 lei = 60 lei, -10% (nu -30% „Produsul zilei”, finanțat de Artfest)
  assert.deepEqual([v.originalUnitPriceCents, v.unitPriceCents, v.discountPercent, v.promoLabel], [6000, 5400, 10, "Reducere magazin"]);
  assert.deepEqual(v.options, [{ label: "Culoare", value: "verde" }]);
  assert.deepEqual(v.customAnswers, { nume: "Ana" }, "câmpurile necunoscute se ignoră");
  // promoția fără canal declarat (marketplace) nu se aplică pe domeniul propriu
  assert.deepEqual([s.unitPriceCents, s.originalUnitPriceCents, s.hasDiscount], [5000, null, false]);
  assert.deepEqual(cart.summary, { itemsCount: 3, subtotalCents: 17000, discountCents: 1200, totalCents: 15800, currency: "RON" });
  assert.equal(cart.ready, true);
});

test("variantă inexistentă / lipsă și personalizare obligatorie lipsă: linie invalidă", async () => {
  const cart = await run([
    { productId: "variante", selectedOptions: { culoare: "albastru" }, customAnswers: { nume: "Ana" } },
    { productId: "variante", selectedOptions: {}, customAnswers: { nume: "Ana" } },
    { productId: "variante", selectedOptions: { culoare: "rosu" } },
    { productId: "variante", selectedOptions: { culoare: "rosu" }, customAnswers: { nume: "Ana", poza: "javascript:alert(1)" } },
  ]);
  assert.deepEqual(cart.lines.map((l) => [l.status, l.reason ?? null]), [
    ["invalid", "invalid_variant"],
    ["invalid", "invalid_variant"],
    ["invalid", "invalid_customization"],
    ["ok", null],
  ]);
  assert.match(cart.lines[2].messages[0], /Completează „Nume”/);
  assert.equal(cart.lines[2].unitPriceCents, 4500, "varianta validă: prețul ei, chiar fără personalizare");
  assert.equal(cart.lines[0].unitPriceCents, undefined);
  assert.deepEqual(cart.lines[3].customAnswers, { nume: "Ana" }, "o „fotografie” care nu e adresă http(s) se ignoră");
});

test("stoc pe produs, comun tuturor liniilor; cantitatea se reduce, cu mesaj", async () => {
  const cart = await run([
    { productId: "simplu", qty: 2, selectedOptions: { x: "" } },
    { productId: "simplu", qty: 2 },
  ]);
  // aceeași configurație de două ori -> o linie, 4 cerute din 3
  assert.equal(cart.lines.length, 1);
  assert.deepEqual([cart.lines[0].status, cart.lines[0].qty, cart.lines[0].maxQty], ["adjusted", 3, 3]);
  assert.match(cart.lines[0].messages[0], /Mai sunt disponibile doar 3 bucăți/);
  assert.equal(cart.ready, false, "schimbările trebuie văzute de client înainte de finalizare");

  // linii diferite ale aceluiași produs împart același stoc
  const split = await run([{ productId: "simplu", qty: 2 }, { productId: "simplu", qty: 2, customAnswers: { altceva: "1" } }]);
  assert.deepEqual(split.lines.map((l) => [l.status, l.qty, l.maxQty]), [["ok", 2, 3], ["adjusted", 1, 1]]);
});

test("stoc pe variante: varianta epuizată refuzată, cealaltă limitată", async () => {
  const cart = await run([
    { productId: "stocVariante", qty: 5, selectedOptions: { marime: "S" } },
    { productId: "stocVariante", qty: 1, selectedOptions: { marime: "M" } },
  ]);
  assert.deepEqual(cart.lines.map((l) => [l.status, l.qty]), [["adjusted", 2], ["unavailable", 0]]);
});

test("prețul schimbat de la adăugare: mesaj clar, se folosește prețul actual", async () => {
  const cart = await run([{ productId: "comanda", qty: 1, seenUnitPriceCents: 4500 }]);
  const [line] = cart.lines;
  assert.deepEqual([line.status, line.unitPriceCents, line.priceChanged], ["adjusted", 5000, { fromCents: 4500, toCents: 5000 }]);
  assert.match(line.messages[0], /de la 45,00 lei la 50,00 lei/);
  // același preț ca la adăugare: nimic de comunicat
  assert.equal((await run([{ productId: "comanda", seenUnitPriceCents: 5000 }])).ready, true);
});

test("prea multe linii sau format invalid: refuzat; nicio scriere", async () => {
  await assert.rejects(run(Array.from({ length: MAX_STOREFRONT_CART_LINES + 1 }, (_, i) => ({ productId: `p${i}` }))), { code: "cart_too_large" });
  await assert.rejects(run("nu e listă"), { code: "invalid_cart" });
  const db = fakeDb();
  await run([{ productId: "simplu", qty: 1 }, { productId: "stocVariante", selectedOptions: { marime: "S" } }], db);
  assert.ok(db.calls.every((c) => c.endsWith(".findMany")), db.calls.join());
  // cantități absurde -> 1..99
  const cart = await run([{ productId: "comanda", qty: -5 }, { productId: "variante", qty: 500, selectedOptions: { culoare: "rosu" }, customAnswers: { nume: "A" } }]);
  assert.deepEqual(cart.lines.map((l) => l.qty), [1, 99]);
});

test("grup repetat: număr de membri între minim și maxim, câmpuri obligatorii", () => {
  const product = base({
    optionsSchema: [{ key: "culoare", label: "Culoare", options: ["alb"] }],
    customSchema: [{ key: "nume", label: "Nume", type: "text" }],
    repeatedGroups: [{ key: "items", itemLabel: "Membru", minItems: 1, maxItems: 2, fields: [{ key: "culoare", source: "option" }, { key: "nume", label: "Nume", required: true }] }],
  });
  assert.match(validateCustomization(product, {}, {}).message, /cel puțin 1 × „Membru”/);
  assert.match(validateCustomization(product, {}, { items: [{}, {}, {}] }).message, /cel mult 2/);
  assert.match(validateCustomization(product, {}, { items: [{ culoare: "alb" }] }).message, /Completează „Nume” \(Membru 1\)/);
  const ok = validateCustomization(product, {}, { items: [{ culoare: "alb", nume: "Ana" }] });
  assert.deepEqual([ok.ok, ok.repeatedGroupAnswers], [true, { items: [{ culoare: "alb", nume: "Ana" }] }]);
});

test("pagina de produs: dreptul de cumpărare și intervalul de preț vin de pe server", async () => {
  const db = fakeDb();
  const opts = { db, promotion: null };
  assert.deepEqual(await productPurchaseInfo(PRODUCTS.find((p) => p.id === "oferta"), opts), {
    canAddToCart: false, reason: "quote_only", maxQty: 0, priceRange: { minCents: 5000, maxCents: 5000 }, variantStock: null,
  });
  assert.equal((await productPurchaseInfo(PRODUCTS.find((p) => p.id === "simplu"), opts)).maxQty, 3);
  const variante = await productPurchaseInfo(PRODUCTS.find((p) => p.id === "variante"), { db, promotion: PROMOS.variante[0] });
  assert.deepEqual(variante.priceRange, { minCents: 4500, maxCents: 5400 }, "reducerea canalului e inclusă");
  const stoc = await productPurchaseInfo(PRODUCTS.find((p) => p.id === "stocVariante"), opts);
  assert.deepEqual(stoc.variantStock, [
    { combinationKey: VARIANTS[0].combinationKey, available: true, maxQty: 2 },
    { combinationKey: VARIANTS[1].combinationKey, available: false, maxQty: 0 },
  ]);
});
