// Selectarea întregului card și bara „Activează abonamentul …”.
// Rulare: node --test src/pages/Vendor/Subscription/planPicker.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { SUBSCRIPTION_PLANS } from "./subscriptionPlansContent.js";
import {
  comparisonGroupsWithLaunchOffer,
  launchPromoView,
  nextPlanCode,
  normalizeLaunchOffer,
  offerForCard,
  planAction,
  plansWithLaunchOffer,
  purchaseBarView,
} from "./subscriptionView.js";
import { COMPARISON_GROUPS } from "./subscriptionPlansContent.js";

const plan = (code) => SUBSCRIPTION_PLANS.find((p) => p.code === code);
const basicSub = { plan: { code: "basic" }, period: "month", actions: { checkout: true, change: false }, availableOffer: null };
const proSub = { plan: { code: "pro" }, period: "month", actions: { checkout: false, change: true }, availableOffer: null };

test("săgețile mută selecția circular; Home / End; alte taste nu", () => {
  const codes = ["basic", "pro", "business"];
  assert.equal(nextPlanCode(codes, "pro", "ArrowRight"), "business");
  assert.equal(nextPlanCode(codes, "business", "ArrowDown"), "basic");
  assert.equal(nextPlanCode(codes, "basic", "ArrowLeft"), "business");
  assert.equal(nextPlanCode(codes, null, "ArrowRight"), "basic");
  assert.equal(nextPlanCode(codes, null, "ArrowUp"), "business");
  assert.equal(nextPlanCode(codes, "pro", "Home"), "basic");
  assert.equal(nextPlanCode(codes, "pro", "End"), "business");
  assert.equal(nextPlanCode(codes, "pro", "a"), null);
});

test("furnizor pe Basic: „Activează abonamentul Pro / Business”, cu prețul perioadei alese", () => {
  for (const [code, period] of [["pro", "month"], ["business", "year"]]) {
    const choice = { planCode: code, period, subscription: basicSub, purchasable: true };
    const bar = purchaseBarView({ plan: plan(code), period, action: planAction(choice), offer: offerForCard(choice), subscription: basicSub });
    const price = plan(code).prices[period];
    // prețul efectiv e pe buton și în textul de dinainte de Stripe
    assert.equal(bar.button, `Activează ${code === "pro" ? "Pro" : "Business"} – ${price.label}${price.suffix}`);
    assert.match(bar.summary, period === "year" ? /plată anuală/ : /plată lunară/);
    assert.equal(bar.detail, `Plătești acum ${price.label}, apoi ${price.label}${price.suffix}, cu reînnoire automată.`);
  }
});

test("oferta de lansare apare în bară doar când serverul o oferă pentru plan + perioadă", () => {
  const sub = { ...basicSub, availableOffer: { planCode: "pro", period: "month", priceCents: 9900, months: 12 } };
  const monthly = { planCode: "pro", period: "month", subscription: sub, purchasable: true };
  const bar = purchaseBarView({ plan: plan("pro"), period: "month", action: planAction(monthly), offer: offerForCard(monthly), subscription: sub });
  // înainte de Stripe: cât plătește acum, lunar în primul an și după ofertă
  assert.equal(bar.button, "Activează Pro – 99 lei/lună");
  assert.equal(bar.summary, "Pro · plată lunară · Ofertă de lansare");
  assert.equal(bar.detail, "Plătești acum 99 lei. Următoarele 11 plăți lunare: 99 lei. Din luna a 13-a: 149 lei/lună, automat.");
  const yearly = { ...monthly, period: "year" };
  assert.equal(offerForCard(yearly), null);
  const yearBar = purchaseBarView({ plan: plan("pro"), period: "year", action: planAction(yearly), offer: offerForCard(yearly), subscription: sub });
  assert.equal(yearBar.button, "Activează Pro – 1.490 lei/an");
});

test("ultimul loc ocupat între timp: fără ofertă, bara arată 149 lei și cere un nou click", () => {
  // serverul a refuzat cu price_changed, pagina a reîncărcat abonamentul: availableOffer = null
  const after = { ...basicSub, availableOffer: null };
  const choice = { planCode: "pro", period: "month", subscription: after, purchasable: true };
  const bar = purchaseBarView({ plan: plan("pro"), period: "month", action: planAction(choice), offer: offerForCard(choice), subscription: after });
  assert.equal(bar.button, "Activează Pro – 149 lei/lună");
  assert.doesNotMatch(bar.detail, /99/);
});

test("caseta ofertei: doar cu oferta disponibilă; locurile = cele din Admin; tabelul urmează aceeași regulă", () => {
  const offer = normalizeLaunchOffer({ launchOffer: { planCode: "pro", period: "month", priceCents: 9900, months: 12, maxClaims: 20 } });
  assert.equal(
    launchPromoView(offer, 14900).text,
    "Ofertă de lansare – 99 lei/lună în primul an, apoi 149 lei/lună. Disponibilă primilor 20 de abonați Pro eligibili."
  );
  assert.equal(launchPromoView({ ...offer, maxClaims: 15 }, 14900).conditions, "Disponibilă primilor 15 abonați Pro eligibili.");
  assert.equal(launchPromoView({ ...offer, maxClaims: 1 }, 14900).conditions, "Disponibilă primului abonat Pro eligibil.");

  const withOffer = plansWithLaunchOffer(SUBSCRIPTION_PLANS, offer);
  assert.equal(withOffer.find((p) => p.code === "pro").promo.conditions, "Disponibilă primilor 20 de abonați Pro eligibili.");
  assert.ok(withOffer.filter((p) => p.code !== "pro").every((p) => !p.promo));
  // epuizată, oprită sau răspuns lipsă: niciun card nu o mai prezintă
  for (const response of [null, {}, { launchOffer: null }, { launchOffer: { priceCents: 9900, months: 12, maxClaims: 0 } }]) {
    assert.ok(plansWithLaunchOffer(SUBSCRIPTION_PLANS, normalizeLaunchOffer(response)).every((p) => !p.promo));
    const rows = comparisonGroupsWithLaunchOffer(COMPARISON_GROUPS, normalizeLaunchOffer(response), 14900).flatMap((g) => g.rows);
    assert.ok(!rows.some((r) => r.label === "Ofertă de lansare"));
  }
  const row = comparisonGroupsWithLaunchOffer(COMPARISON_GROUPS, offer, 14900).flatMap((g) => g.rows).find((r) => r.label === "Ofertă de lansare");
  assert.deepEqual(row.values, [false, "99 lei/lună în primul an, apoi 149 lei/lună. Disponibilă primilor 20 de abonați Pro eligibili.", false]);
});

test("abonament activ: fluxul existent de schimbare, fără checkout nou; Basic doar prin anulare", () => {
  const choice = { planCode: "business", period: "month", subscription: proSub, purchasable: true };
  const bar = purchaseBarView({ plan: plan("business"), period: "month", action: planAction(choice), offer: null, subscription: proSub });
  assert.equal(planAction(choice).type, "change");
  assert.equal(bar.button, "Schimbă planul");
  const current = purchaseBarView({ plan: plan("pro"), period: "month", action: planAction({ ...choice, planCode: "pro" }), offer: null, subscription: proSub });
  assert.equal(current.button, null);
  const basic = purchaseBarView({ plan: plan("basic"), period: "month", action: planAction({ ...choice, planCode: "basic" }), offer: null, subscription: proSub });
  assert.equal(basic.button, null);
  assert.match(basic.detail, /anulează abonamentul/);
});

test("plan care nu se poate cumpăra: fără buton; nimic selectat: îndemn", () => {
  const choice = { planCode: "pro", period: "month", subscription: basicSub, purchasable: false };
  assert.equal(purchaseBarView({ plan: plan("pro"), period: "month", action: planAction(choice), offer: null, subscription: basicSub }).button, null);
  assert.equal(purchaseBarView({ plan: null }).button, null);
});
