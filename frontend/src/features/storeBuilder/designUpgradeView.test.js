import { test } from "node:test";
import assert from "node:assert/strict";
import { DESIGN_UPGRADE_URL, designUpgradeView } from "./designUpgradeView.js";

const PLANS = {
  items: [
    { code: "basic", priceCents: 0, interval: "month" },
    { code: "pro", priceCents: 14900, interval: "month" },
    { code: "business", priceCents: 29900, interval: "month" },
  ],
};

test("prețurile vin din configurația existentă (/api/billing/plans); fără răspuns, nu se afișează prețuri inventate", () => {
  const view = designUpgradeView({ plansResponse: PLANS });
  assert.deepEqual(view.prices.map((p) => [p.code, p.label]), [["pro", "149 lei/lună"], ["business", "299 lei/lună"]]);
  assert.deepEqual(designUpgradeView({}).prices, []);
  assert.ok(view.benefits.some((b) => /Salvezi designul personalizat/.test(b)));
  assert.equal(DESIGN_UPGRADE_URL, "/setari?tab=subscription&plan=pro");
});

test("oferta de lansare apare DOAR dacă serverul o declară disponibilă acestui furnizor", () => {
  const offer = { planCode: "pro", period: "month", priceCents: 9900, months: 12, maxClaims: 20 };
  assert.equal(designUpgradeView({ plansResponse: PLANS, subscription: { availableOffer: null } }).offer, null, "neeligibil");
  assert.equal(designUpgradeView({ plansResponse: PLANS }).offer, null);
  const shown = designUpgradeView({ plansResponse: PLANS, subscription: { availableOffer: offer } }).offer;
  assert.match(shown.headline, /99 lei\/lună în primul an/);
  assert.match(shown.after, /apoi 149 lei\/lună/);
  // ofertă pentru alt plan / perioadă sau fără prețul întreg cunoscut: nu se afișează
  assert.equal(designUpgradeView({ plansResponse: PLANS, subscription: { availableOffer: { ...offer, period: "year" } } }).offer, null);
  assert.equal(designUpgradeView({ subscription: { availableOffer: offer } }).offer, null);
});

test("publicarea pe domeniu apare ca disponibilă doar dacă e lansată", () => {
  assert.ok(designUpgradeView({ publishLaunched: true }).benefits.includes("Publici magazinul pe domeniul tău propriu."));
  assert.ok(designUpgradeView({ publishLaunched: false }).benefits.some((b) => /în curând/.test(b)));
});
