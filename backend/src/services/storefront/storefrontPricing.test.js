// node --test src/services/storefront/storefrontPricing.test.js
// Regula prețului pe domeniul propriu: doar promoțiile finanțate integral de furnizor ȘI declarate pentru
// canalul OWN_STORE. Candidații sunt injectați (fără bază de date).

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://test:test@127.0.0.1:5";

import { test } from "node:test";
import assert from "node:assert/strict";
import { SALES_CHANNELS, applyOwnStorePricing, isFullyVendorFunded, promotionAllowedOnOwnStore } from "./storefrontPricing.js";

const vendorPromo = (extra = {}) => ({
  active: true,
  source: "COLLECTION",
  label: "Reducerea mea",
  totalDiscountPercent: 20,
  platformDiscountPercent: 0,
  vendorDiscountPercent: 20,
  fundingSource: "VENDOR",
  channels: [SALES_CHANNELS.OWN_STORE],
  ...extra,
});

test("eligibilitate: doar finanțare integrală a furnizorului + canal declarat explicit", () => {
  assert.equal(promotionAllowedOnOwnStore(vendorPromo()), true);
  assert.equal(promotionAllowedOnOwnStore(vendorPromo({ channels: [SALES_CHANNELS.MARKETPLACE, SALES_CHANNELS.OWN_STORE] })), true, "ambele canale");
  // nesigur => nu se aplică
  assert.equal(promotionAllowedOnOwnStore(vendorPromo({ channels: undefined })), false, "fără canal declarat");
  assert.equal(promotionAllowedOnOwnStore(vendorPromo({ channels: [SALES_CHANNELS.MARKETPLACE] })), false, "doar marketplace");
  assert.equal(promotionAllowedOnOwnStore(vendorPromo({ fundingSource: "PLATFORM_COMMISSION" })), false, "colecție Artfest (comision)");
  assert.equal(promotionAllowedOnOwnStore(vendorPromo({ fundingSource: "HOMEPAGE_FEATURE" })), false, "Produsul zilei / Artizanul săptămânii");
  assert.equal(promotionAllowedOnOwnStore(vendorPromo({ fundingSource: "SHARED", platformDiscountPercent: 10, vendorDiscountPercent: 10 })), false, "parțial Artfest");
  assert.equal(promotionAllowedOnOwnStore(vendorPromo({ platformDiscountPercent: 5, vendorDiscountPercent: 15 })), false);
  assert.equal(promotionAllowedOnOwnStore(vendorPromo({ active: false })), false);
  assert.equal(promotionAllowedOnOwnStore(null), false);
  assert.equal(isFullyVendorFunded(vendorPromo()), true);
});

const product = (id, priceCents = 10000, extra = {}) => ({ id, serviceId: "s1", priceCents, currency: "RON", orderMode: "DIRECT", ...extra });
const candidates = (map) => async () => new Map(Object.entries(map));

test("calculul existent (cea mai bună promoție eligibilă), cu filtrarea canalului; marketplace-ul nu e atins", async () => {
  const artfest = { ...vendorPromo({ totalDiscountPercent: 40, fundingSource: "PLATFORM_COMMISSION", platformDiscountPercent: 40, vendorDiscountPercent: 0, channels: undefined }) };
  const [a, b, c, q] = await applyOwnStorePricing(
    [product("a"), product("b"), product("c"), product("q", 10000, { orderMode: "QUOTE_ONLY" })],
    {
      loadCandidates: candidates({
        a: [artfest], // doar Artfest => preț de bază
        b: [artfest, vendorPromo({ totalDiscountPercent: 10, vendorDiscountPercent: 10 })], // se aplică doar cea eligibilă
        c: [vendorPromo({ totalDiscountPercent: 10, vendorDiscountPercent: 10 }), vendorPromo({ totalDiscountPercent: 25, vendorDiscountPercent: 25 })],
        q: [vendorPromo()],
      }),
    }
  );
  assert.deepEqual([a.priceCents, a.hasDiscount], [10000, false]);
  assert.deepEqual([b.priceCents, b.originalPriceCents, b.discountPercent, b.hasDiscount], [9000, 10000, 10, true]);
  assert.deepEqual([c.priceCents, c.discountPercent], [7500, 25], "cea mai mare promoție eligibilă (regula existentă)");
  assert.deepEqual([q.priceCents, q.hasDiscount], [10000, false], "produsele la cerere nu primesc reduceri (regula existentă)");
  for (const p of [a, b, c, q]) {
    for (const key of ["platformDiscountPercent", "vendorDiscountPercent", "promoFundingSource", "discount"]) assert.equal(p[key], undefined, key);
  }
});

test("listă goală: nicio interogare", async () => {
  let called = false;
  assert.deepEqual(await applyOwnStorePricing([], { loadCandidates: async () => { called = true; } }), []);
  assert.equal(called, false);
});
