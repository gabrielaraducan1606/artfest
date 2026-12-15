// Teste unitare (fără DB): prețul din catalog = calculul POS; campanii ARTFEST / VENDOR; fără cumul;
// rotunjire; ambalajele excluse de la reducere; formate (telefon, date, nume); sugestii de categorii.
// Rulare: node --test src/services/fairCatalogPricing.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import { applyPromoToLine, customerQuote, financialBreakdown, pickPromo, posLine, promoMatches } from "./fairCatalogPricing.js";
import { computeLine, percentOfCents } from "./artfestFairPosService.js";
import { totalsOf, quoteHashOf, matchesSearch } from "./fairCatalogService.js";
import { normalizePhone, validCustomerName, isIsoDate, plainDescription, bucharestDate, formatPhoneDisplay } from "../lib/fairCatalogFormat.js";
import { suggestedCategorySlugs, promoActivationApproved } from "../config/artfestFairCatalog.js";

const fair = { id: "f1", commissionBps: 1000 };
const now = new Date("2026-12-15T10:00:00Z");
const vendorLine = (extra = {}) => ({ id: "i1", fairId: "f1", vendorId: "v1", registrationId: "r1", priceSnapshotCents: 10000, finalPriceCents: null, accessoriesUnitCents: 0, accessories: null, ...extra });
const artfestLine = (extra = {}) => ({ id: "a1", fairId: "f1", vendorId: null, registrationId: null, priceSnapshotCents: 5000, finalPriceCents: null, accessoriesUnitCents: 0, ...extra });
const promo = (extra = {}) => ({ id: "p1", status: "ACTIVE", percentBps: 1000, scope: "ALL", funding: "ARTFEST", itemIds: [], vendorConsents: [], createdAt: "2026-12-01", ...extra });

function priced(line, p, quantity = 1, discounts = []) {
  const base = posLine({ line, fair, quantity, discounts, now });
  return applyPromoToLine({ base, promo: p, line, fair, quantity, discounts, now });
}

test("prețul fără campanie = prețul POS (declarat + 10% adaos)", () => {
  const r = priced(vendorLine(), null);
  assert.equal(r.c.lineGrossCents, 11000);
  assert.equal(r.c.vendorNetCents, 10000);
  assert.deepEqual(customerQuote(r), { unitListCents: 11000, lineListCents: 11000, lineDiscountCents: 0, lineTotalCents: 11000 });
});

test("ARTFEST 10%: vânzătorul neutru, Artfest suportă diferența (exemplele din audit)", () => {
  const cases = [
    { line: vendorLine(), client: 9900, vendor: 10000, artfest: -100 },
    { line: vendorLine({ priceSnapshotCents: 3900 }), client: 3861, vendor: 3900, artfest: -39 },
    { line: vendorLine({ priceSnapshotCents: 4000, accessoriesUnitCents: 500, accessories: [{ name: "Cutie", totalCents: 500 }] }), client: 4410, vendor: 4000, artfest: 410 },
    { line: vendorLine({ finalPriceCents: 13000 }), client: 11700, vendor: 10000, artfest: 1700 },
  ];
  for (const c of cases) {
    const r = priced(c.line, promo());
    const f = financialBreakdown(r, c.line);
    assert.equal(f.customerPaysCents, c.client);
    assert.equal(f.vendorNetCents, c.vendor);
    assert.equal(f.artfestCents, c.artfest);
    assert.equal(f.artfestNegative, c.artfest < 0);
    assert.deepEqual(r.posInput, { discountBps: 1000 });
  }
});

test("produs propriu Artfest: încasarea integral Artfest, marcată ca „nu e profit”", () => {
  const r = priced(artfestLine(), promo());
  const f = financialBreakdown(r, artfestLine());
  assert.equal(f.customerPaysCents, 4500);
  assert.equal(f.vendorNetCents, 0);
  assert.equal(f.artfestCents, 4500);
  assert.equal(f.revenueIsNotProfit, true);
});

test("VENDOR 10%: preț efectiv la casă (reducere suportată de vânzător, regula POS „comision redus”)", () => {
  const r = priced(vendorLine(), promo({ funding: "VENDOR" }));
  assert.equal(r.c.lineGrossCents, 9900);
  assert.equal(r.c.vendorNetCents, 8910);
  assert.deepEqual(r.posInput, { effectiveUnitPriceCents: 9900 });
  // identic cu POS-ul pentru prețul introdus la casă
  const pos = computeLine({ listUnitPriceCents: 11000, quantity: 1, commissionBps: 1000, discount: { type: "FIXED_AMOUNT", amountCents: 1100, fundingSource: "VENDOR", manual: true }, declaredUnitPriceCents: 10000, markupBps: 1000 });
  assert.equal(pos.vendorNetCents, r.c.vendorNetCents);
});

test("fără cumul: reducerea automată POS exclude campania catalogului", () => {
  const auto = [{ id: "d1", fairId: "f1", status: "ACTIVE", fundingSource: "VENDOR", scope: "INVENTORY_ITEM", inventoryItemId: "i1", type: "PERCENT", percentBps: 500 }];
  const r = priced(vendorLine(), promo(), 1, auto);
  assert.equal(r.promo, null);
  assert.equal(r.c.lineGrossCents, 10450);
  assert.deepEqual(r.posInput, {});
});

test("rotunjire: reducerea se calculează pe linie, ca în POS (nu × cantitate)", () => {
  const line = vendorLine({ finalPriceCents: 4295 });
  const r = priced(line, promo(), 3);
  assert.equal(r.c.lineListCents, 12885);
  assert.equal(r.c.lineDiscountCents, percentOfCents(12885, 1000));
  assert.equal(r.c.lineDiscountCents, 1289);
  assert.equal(r.c.lineGrossCents, 11596);
});

test("pickPromo: activare neaprobată, acord vânzător, ținte, perioadă", () => {
  const line = vendorLine();
  assert.equal(pickPromo([promo()], { line, now, activationApproved: false }), null);
  assert.equal(pickPromo([promo({ funding: "VENDOR" })], { line, now, activationApproved: true }), null);
  assert.ok(pickPromo([promo({ funding: "VENDOR", vendorConsents: [{ vendorId: "v1" }] })], { line, now, activationApproved: true }));
  assert.equal(pickPromo([promo({ scope: "ARTFEST_OWN" })], { line, now, activationApproved: true }), null);
  assert.ok(pickPromo([promo({ scope: "ARTFEST_OWN" })], { line: artfestLine(), now, activationApproved: true }));
  assert.ok(promoMatches(promo({ scope: "CATEGORY", categoryId: "c1" }), { line, categoryIds: ["c1"], now }));
  assert.equal(promoMatches(promo({ scope: "CATEGORY", categoryId: "c1" }), { line, categoryIds: [], now }), false);
  assert.equal(promoMatches(promo({ endsAt: "2026-12-14T00:00:00Z" }), { line, now }), false);
  assert.equal(promoMatches(promo({ startsAt: "2026-12-16T00:00:00Z" }), { line, now }), false);
  assert.equal(promoMatches(promo({ status: "DRAFT" }), { line, now }), false);
  const best = pickPromo([promo({ id: "a", percentBps: 500 }), promo({ id: "b", percentBps: 1500 })], { line, now, activationApproved: true });
  assert.equal(best.id, "b");
});

test("totaluri: reducerea produselor NU se aplică ambalajelor", () => {
  const lines = [
    { kind: "PRODUCT", id: "i1", quantity: 2, unitListCents: 11000, lineListCents: 22000, lineDiscountCents: 2200, lineTotalCents: 19800 },
    { kind: "PACKAGING", packagingKind: "BAG", id: "p1", quantity: 2, unitListCents: 500, lineListCents: 1000, lineDiscountCents: 0, lineTotalCents: 1000 },
    { kind: "PACKAGING", packagingKind: "WRAP", id: "p2", quantity: 1, unitListCents: 1000, lineListCents: 1000, lineDiscountCents: 0, lineTotalCents: 1000 },
  ];
  const t = totalsOf(lines);
  assert.deepEqual(t, { productsListCents: 22000, productsDiscountCents: 2200, productsCents: 19800, bagsCents: 1000, wrapCents: 1000, savingsCents: 2200, totalCents: 21800, itemCount: 2 });
  assert.equal(quoteHashOf(lines, t), quoteHashOf([...lines].reverse(), t));
});

test("telefon: formate românești și internaționale", () => {
  assert.equal(normalizePhone("0712 345 678"), "+40712345678");
  assert.equal(normalizePhone("+40 712-345-678"), "+40712345678");
  assert.equal(normalizePhone("0040712345678"), "+40712345678");
  assert.equal(normalizePhone("0238 123 456"), "+40238123456");
  assert.equal(normalizePhone("+4915112345678"), "+4915112345678");
  for (const bad of ["", "123", "0812345678", "07123", "abc0712345678", "+0712345678", "07123456789"]) assert.equal(normalizePhone(bad), null, bad);
  assert.equal(formatPhoneDisplay("+40712345678"), "0712 345 678");
});

test("nume, date, descriere, căutare fără diacritice", () => {
  assert.equal(validCustomerName("Ana Popescu"), "Ana Popescu");
  assert.equal(validCustomerName("Ștefan Ionuț"), "Ștefan Ionuț");
  for (const bad of ["", "Al", "12345", "http://spam.ro", "<b>x</b>"]) assert.equal(validCustomerName(bad), null, bad);
  assert.equal(isIsoDate("2026-12-24"), true);
  assert.equal(isIsoDate("2026-02-30"), false);
  assert.equal(bucharestDate(new Date("2026-12-14T22:30:00Z")), "2026-12-15");
  assert.equal(plainDescription("<p>Lumânare <b>parfumată</b></p><script>x</script>"), "Lumânare parfumată");
  assert.equal(matchesSearch({ title: "Lumânare parfumată", creator: "Atelier Ștefănescu" }, "lumanare stefanescu"), true);
  assert.equal(matchesSearch({ title: "Cană ceramică", creator: "X" }, "CANA"), true);
  assert.equal(matchesSearch({ title: "Cană", creator: "X" }, "brățară"), false);
});

test("sugestii deterministe din categoria marketplace; activarea campaniilor blocată implicit", () => {
  assert.deepEqual(suggestedCategorySlugs("home_lumanari-parfumate"), ["lumanari-parfumate"]);
  assert.deepEqual(suggestedCategorySlugs("bijuterii_cercei"), ["bijuterii-accesorii"]);
  assert.deepEqual(suggestedCategorySlugs("cadouri_pentru-parinti"), ["pentru-mama", "pentru-tata"]);
  assert.deepEqual(suggestedCategorySlugs("papetarie_invitatii-nunta"), []);
  assert.deepEqual(suggestedCategorySlugs(null), []);
  // aprobarea vine DOAR din Admin (setări); variabila de mediu nu mai aprobă, „off” e oprire de urgență
  assert.equal(promoActivationApproved({ env: {} }), false);
  assert.equal(promoActivationApproved({ settings: null, env: { FAIR_CATALOG_PROMOS_ACTIVATION: "approved" } }), false);
  assert.equal(promoActivationApproved({ settings: { promosApprovedAt: null }, env: {} }), false);
  assert.equal(promoActivationApproved({ settings: { promosApprovedAt: new Date() }, env: {} }), true);
  assert.equal(promoActivationApproved({ settings: { promosApprovedAt: new Date() }, env: { FAIR_CATALOG_PROMOS_ACTIVATION: "off" } }), false);
});
