// Rulare: node --test src/pages/Vendor/Subscription/subscriptionView.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { LAUNCH_OFFER, SUBSCRIPTION_PLAN_DEFINITIONS } from "../../../../../backend/src/config/subscriptionPlans.js";
import { COMPARISON_GROUPS, SUBSCRIPTION_PLANS, formatBpsPercent } from "./subscriptionPlansContent.js";
import { ownCodeAdvantage, ownOrdersRate } from "./commissionTexts.js";
import { cancelConfirmation, describeSubscription, needsReconcile, offerForCard, planAction, takeWelcome, welcomeKey } from "./subscriptionView.js";

const BASIC = { artfestOrdersBps: 1200, ownOrdersBps: 500 };
const PRO = { artfestOrdersBps: 500, ownOrdersBps: 0 };
const BUSINESS = { artfestOrdersBps: 300, ownOrdersBps: 0 };

const sub = (extra = {}) => ({
  plan: { code: "pro", name: "Pro" },
  state: "active",
  period: "month",
  priceCents: 14900,
  commissions: PRO,
  nextPaymentAt: "2027-02-01T10:00:00Z",
  nextPaymentCents: 14900,
  paidThrough: "2027-02-01T10:00:00Z",
  graceEndsAt: null,
  actions: { checkout: false, change: true, cancel: true, reactivate: false },
  ...extra,
});

test("prețurile și comisioanele afișate = configurația din backend", () => {
  const lei = (cents) => `${(cents / 100).toLocaleString("ro-RO")} lei`;
  for (const [i, plan] of SUBSCRIPTION_PLAN_DEFINITIONS.entries()) {
    const card = SUBSCRIPTION_PLANS[i];
    const own = plan.meta.commissions.ownOrdersBps ?? 500;
    assert.equal(card.code, plan.code);
    assert.equal(card.prices.month.label, lei(plan.priceCents));
    assert.equal(card.prices.month.cents, plan.priceCents);
    if (plan.priceCents) assert.equal(card.prices.year.label, lei(plan.meta.pricing.yearPriceCents));
    if (plan.priceCents) assert.equal(card.prices.year.cents, plan.meta.pricing.yearPriceCents);
    assert.deepEqual(card.commissions.map((c) => c.value).sort(), [formatBpsPercent(plan.commissionBps), formatBpsPercent(own)].sort());
    const row = (label) => COMPARISON_GROUPS[0].rows.find((r) => r.label === label).values[i];
    assert.equal(row("Preț lunar"), card.prices.month.label);
    assert.equal(row("Comenzi proprii eligibile"), `${formatBpsPercent(own)} comision`);
    assert.equal(row("Comenzi aduse de platformă"), `${formatBpsPercent(plan.commissionBps)} comision`);
  }
});

test("textele despre comenzile proprii folosesc planul efectiv; fără plan încărcat nu au procente", () => {
  assert.match(ownCodeAdvantage(BASIC), /de la 12% la 5%.*7 puncte procentuale.*Peste 7%/);
  assert.match(ownCodeAdvantage(PRO), /de la 5% la 0%.*5 puncte/);
  assert.match(ownCodeAdvantage(BUSINESS), /de la 3% la 0%.*3 puncte/);
  assert.equal(ownCodeAdvantage({ artfestOrdersBps: 500, ownOrdersBps: 500 }), "Comisionul Artfest pentru aceste vânzări este 5%.");
  assert.deepEqual([BASIC, PRO, BUSINESS].map(ownOrdersRate), ["5%", "0%", "0%"]);
  for (const text of [ownCodeAdvantage(null), ownOrdersRate(null), ownOrdersRate({})]) assert.doesNotMatch(text, /\d/);
});

test("starea afișată: plată următoare, anulare, grație", () => {
  const facts = (s) => Object.fromEntries(describeSubscription(s).facts);
  assert.equal(facts(sub())["Următoarea plată"], "1 februarie 2027, 149 lei");
  assert.equal(facts(sub())["Preț"], "149 lei/lună");

  const canceling = sub({ state: "canceling", nextPaymentAt: null });
  assert.equal(facts(canceling)["Expiră la"], "1 februarie 2027");
  assert.match(describeSubscription(canceling).notice, /Nu se mai face nicio plată/);

  const grace = sub({ state: "grace", nextPaymentAt: null, graceEndsAt: "2027-02-04T10:00:00Z" });
  assert.equal(describeSubscription(grace).warning, true);
  assert.match(describeSubscription(grace).notice, /4 februarie 2027/);
  assert.match(cancelConfirmation(grace), /imediat pe Basic/);
  assert.match(cancelConfirmation(sub()), /până la 1 februarie 2027/);

  const free = sub({ state: "free", plan: { code: "basic", name: "Basic" }, priceCents: 0, nextPaymentAt: null, paidThrough: null, commissions: BASIC });
  assert.deepEqual(Object.keys(facts(free)), ["Preț", "Comenzi aduse de Artfest", "Comenzi proprii eligibile"]);
});

test("oferta de lansare: doar pe cardul Pro lunar, doar dacă planul se poate cumpăra", () => {
  const { planCode, period, priceCents, months } = LAUNCH_OFFER;
  const offer = { planCode, period, priceCents, months };
  const subscription = sub({ availableOffer: offer });
  const on = (card, cardPeriod, purchasable = true) => offerForCard({ planCode: card, period: cardPeriod, subscription, purchasable });
  assert.equal(on("pro", "month"), offer);
  assert.equal(on("pro", "month", false), null);
  for (const [card, cardPeriod] of [["pro", "year"], ["business", "month"], ["basic", "month"]]) assert.equal(on(card, cardPeriod), null);
  assert.equal(offerForCard({ planCode: "pro", period: "month", subscription: null, purchasable: true }), null);

  const active = sub({ priceCents: 9900, nextPaymentCents: 9900, activeOffer: { endsAt: "2028-01-01T10:00:00Z", regularPriceCents: 14900 } });
  const facts = Object.fromEntries(describeSubscription(active).facts);
  assert.equal(facts["Preț"], "99 lei/lună");
  assert.equal(facts["Oferta de lansare"], "până la 1 ianuarie 2028, apoi 149 lei/lună");
});

test("butoanele planurilor: nimic de cumpărat cât timp serverul nu marchează planul disponibil", () => {
  const free = sub({ plan: { code: "basic", name: "Basic" }, state: "free", period: null, actions: { checkout: true, change: false } });
  const type = (planCode, period, subscription, purchasable) => planAction({ planCode, period, subscription, purchasable }).type;

  for (const purchasable of [false, undefined]) {
    assert.equal(type("pro", "month", free, purchasable), "soon");
    assert.equal(type("business", "year", free, purchasable), "soon");
    assert.equal(type("business", "month", sub(), purchasable), "soon");
  }
  assert.equal(type("basic", "month", free, false), "current");
  assert.equal(type("pro", "month", null, true), "none");
  assert.equal(type("pro", "month", free, true), "checkout");
  assert.equal(type("pro", "month", sub(), true), "current");
  assert.equal(type("pro", "year", sub(), true), "change");
  assert.equal(type("business", "month", sub(), true), "change");
  assert.equal(type("business", "month", sub({ actions: {} }), true), "none"); // anulat / neplătit
});

test("beneficii: stări valide, cele comune apar la toate planurile, fără promisiuni nestabilite", async () => {
  const { AI_CREDITS_EXTRA, AI_CREDITS_NOTE, BENEFIT_STATUS_LABELS, COMMON_BENEFITS, LIMITS_NOTE, PRO_LAUNCH_PROMO, PROPOSED_AI_CREDITS, PROPOSED_LIMITS, groupPlanFeatures } = await import("./subscriptionPlansContent.js");
  const statuses = ["available", ...Object.keys(BENEFIT_STATUS_LABELS)];
  for (const b of [...COMMON_BENEFITS, ...SUBSCRIPTION_PLANS.flatMap((p) => p.features)]) {
    assert.ok(statuses.includes(b.status), b.label);
  }
  // cele 3 beneficii comune apar în fiecare card, cu starea reală
  assert.deepEqual(COMMON_BENEFITS.map((b) => [b.label, b.status]), [
    ["Gestionarea comenzilor și stocurilor", "available"],
    ["Asistent AI gratuit pentru întrebări și utilizarea platformei.", "available"],
    ["Curierat integrat", "preparing"],
    ["Facturare automată", "preparing"],
  ]);
  for (const plan of SUBSCRIPTION_PLANS) for (const b of COMMON_BENEFITS) assert.ok(plan.features.includes(b), `${plan.code}: ${b.label}`);
  const common = COMPARISON_GROUPS.find((g) => g.title === "Incluse în toate abonamentele").rows;
  assert.deepEqual(common.map((r) => r.label), COMMON_BENEFITS.map((b) => b.label));
  for (const row of common) assert.deepEqual(row.values, [true, true, true]);
  for (const row of COMPARISON_GROUPS.flatMap((g) => g.rows)) if (row.status) assert.ok(statuses.includes(row.status), row.label);

  // ce nu e implementat nu apare ca disponibil
  const available = [...COMMON_BENEFITS, ...SUBSCRIPTION_PLANS.flatMap((p) => p.features)].filter((b) => b.status === "available").map((b) => b.label);
  for (const text of ["Curierat integrat", "Facturare automată", "Credite AI", "domeniu", "White-label", "transporturi", "videoclipuri", "Găzduire"]) {
    assert.ok(!available.some((l) => l.toLowerCase().includes(text.toLowerCase())), text);
  }
  // produsele sunt beneficii normale (aceleași valori); doar numărul de magazine rămâne „în analiză”
  assert.deepEqual(SUBSCRIPTION_PLANS.map((p) => p.features.filter((f) => f.status === "analysis").map((f) => f.label)), [
    ["Un magazin"],
    ["Un magazin"],
    ["Maximum trei magazine"],
  ]);
  assert.deepEqual(SUBSCRIPTION_PLANS.map((p) => p.features.find((f) => /produse/i.test(f.label) && f.status === "available")?.label), [
    "50 de produse",
    "150 de produse",
    "Produse nelimitate",
  ]);
  const grouped = SUBSCRIPTION_PLANS.map((p) => groupPlanFeatures(p.features));
  assert.ok(grouped.every((g) => g.available.length && g.analysis.length === 1 && g.preparing.length >= 2));
  assert.ok(grouped.every((g) => g.available.every((f) => !/Curierat|Facturare/.test(f.label))));
  const rows = COMPARISON_GROUPS.flatMap((g) => g.rows);
  const productsRow = rows.find((r) => r.label.startsWith("Produse ("));
  assert.deepEqual([productsRow.values, productsRow.status], [["50", "150", "Nelimitate"], undefined]);
  assert.match(productsRow.label, /variantele nu se numără separat/);
  assert.equal(rows.find((r) => r.key === "aiMonthlyCredits").status, undefined); // credite = beneficiu normal
  // conturile clienților: doar Business, „În curând”
  const { CUSTOMER_ACCOUNTS_BENEFITS } = await import("./subscriptionPlansContent.js");
  assert.equal(CUSTOMER_ACCOUNTS_BENEFITS.length, 4);
  for (const label of CUSTOMER_ACCOUNTS_BENEFITS) {
    const r = rows.find((x) => x.label === label);
    assert.deepEqual([r.status, r.values], ["soon", [false, false, true]], label);
  }
  assert.equal(BENEFIT_STATUS_LABELS.soon, "În curând");
  assert.deepEqual(SUBSCRIPTION_PLANS.map((p) => p.features.some((f) => f.status === "soon")), [false, false, true]);
  assert.deepEqual(rows.find((r) => r.label === "Magazine (propunere)").values, ["1", "1", "Maximum 3"]);
  assert.doesNotMatch(JSON.stringify([SUBSCRIPTION_PLANS, COMPARISON_GROUPS]), /250/);
  assert.deepEqual(PROPOSED_LIMITS, { basic: { products: 50, stores: 1 }, pro: { products: 150, stores: 1 }, business: { products: null, stores: 3 } });
  assert.match(LIMITS_NOTE, /Variantele unui produs nu se numără ca produse separate/);
  const all = JSON.stringify([SUBSCRIPTION_PLANS, COMPARISON_GROUPS]);
  assert.doesNotMatch(all, /Automatizări suplimentare|Suport prioritar|Rapoarte financiare/);
  assert.match(COMMON_BENEFITS.find((b) => b.label === "Curierat integrat").note, /Transportul se plătește separat/);

  assert.deepEqual(PROPOSED_AI_CREDITS, { basic: 20, pro: 100, business: 300 });
  assert.deepEqual(SUBSCRIPTION_PLANS.map((p) => p.aiCredits), [20, 100, 300]);
  assert.match(AI_CREDITS_NOTE, /în pregătire/);
  assert.deepEqual(rows.find((r) => r.label === AI_CREDITS_EXTRA).values, [true, true, true]);
  // oferta Pro: textele evidențiate corespund LAUNCH_OFFER (99 lei, 12 luni) și prețului standard 149
  const pro = SUBSCRIPTION_PLANS.find((p) => p.code === "pro");
  assert.equal(pro.promo, PRO_LAUNCH_PROMO);
  assert.equal(PRO_LAUNCH_PROMO.headline, `${LAUNCH_OFFER.priceCents / 100} lei/lună în primul an`);
  assert.equal(PRO_LAUNCH_PROMO.after, `apoi ${pro.prices.month.label}/lună`);
  assert.equal(PRO_LAUNCH_PROMO.conditions, `Disponibilă primilor ${LAUNCH_OFFER.maxVendors} de abonați Pro eligibili.`);
  assert.equal(
    PRO_LAUNCH_PROMO.text,
    "Ofertă de lansare – 99 lei/lună în primul an, apoi 149 lei/lună. Disponibilă primilor 20 de abonați Pro eligibili."
  );
  assert.equal(PRO_LAUNCH_PROMO.priceCents, LAUNCH_OFFER.priceCents);
  assert.equal(PRO_LAUNCH_PROMO.months, LAUNCH_OFFER.months);
  assert.equal(LAUNCH_OFFER.planCode, "pro");
});

test("domenii: textul comercial exact, 1 domeniu Pro, 3 Business, niciunul Basic; doar „în pregătire”", async () => {
  const { DOMAIN_BENEFIT, DOMAIN_TERMS_NOTE, PLANS_FOOTNOTE } = await import("./subscriptionPlansContent.js");
  assert.equal(DOMAIN_BENEFIT, "Domeniu propriu .ro, găzduire, mentenanță și reînnoire anuală incluse în abonament, conform condițiilor planului.");
  const [basic, pro, business] = SUBSCRIPTION_PLANS.map((p) => p.features);
  assert.ok(!basic.some((f) => /domeniu/i.test(f.label)));
  assert.deepEqual(pro.find((f) => f.label === DOMAIN_BENEFIT)?.status, "preparing");
  assert.equal(business.find((f) => /Trei domenii/.test(f.label))?.status, "preparing");
  const row = COMPARISON_GROUPS.flatMap((g) => g.rows).find((r) => r.label === "Domenii standard .ro incluse");
  assert.deepEqual(row.values, [false, "1", "3, câte unul pe magazin"]);
  assert.ok(!PLANS_FOOTNOTE.includes("Domeniul")); // condițiile au nota lor (DomainTermsNote), în Setări și în pasul 3
  for (const rule of [/pe numele tău/, /prima lună achitată/, /cel puțin 6 luni consecutive/, /plata anuală, dacă abonamentul e activ la scadență/,
    /perioada de grație nu întrerup continuitatea/, /se suspendă/, /designul, configurația, datele și domeniul păstrate/, /nu se acordă automat și se achită separat/]) {
    assert.match(DOMAIN_TERMS_NOTE, rule);
  }
  assert.doesNotMatch(JSON.stringify(SUBSCRIPTION_PLANS), /primul an e suportat/);
});

test("plată neconfirmată: pagina de abonament verifică la Stripe doar pe Basic cu client Stripe", () => {
  assert.equal(needsReconcile(null), false); // încă se încarcă
  assert.equal(needsReconcile({ state: "free", hasStripeCustomer: false, paymentPending: false }), false); // nicio plată începută
  assert.equal(needsReconcile({ state: "free", hasStripeCustomer: true, paymentPending: true }), true); // checkout deschis / plătit fără webhook
  assert.equal(needsReconcile({ state: "free", hasStripeCustomer: true, paymentPending: false }), true); // checkout expirat (31 min), plătit între timp
  for (const state of ["active", "canceling", "grace", "renewing"]) assert.equal(needsReconcile({ state, hasStripeCustomer: true }), false);
});

test("modalul de bun venit: doar pentru o activare Pro / Business confirmată, o singură dată", () => {
  const memory = () => {
    const m = new Map();
    return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) };
  };
  const pro = { state: "active", plan: { code: "pro", name: "Pro" }, paidThrough: "2027-01-17T05:18:03.000Z" };
  const storage = memory();
  // nu fără confirmarea serverului (Basic / plată neconfirmată)
  assert.equal(welcomeKey(null), null);
  assert.equal(takeWelcome({ state: "free", plan: { code: "basic" } }, storage), false);
  assert.equal(takeWelcome({ state: "active", plan: { code: "basic" } }, storage), false);
  // prima confirmare: da; reîncărcare / a doua întoarcere pentru aceeași activare: nu
  assert.equal(takeWelcome(pro, storage), true);
  assert.equal(takeWelcome({ ...pro }, storage), false);
  // altă activare (ex. Business, alt magazin / altă perioadă): din nou o singură dată
  const business = { state: "active", plan: { code: "business", name: "Business" }, paidThrough: "2027-02-01T10:00:00Z" };
  assert.equal(takeWelcome(business, storage), true);
  assert.equal(takeWelcome(business, storage), false);
  // fără storage (mod privat): se afișează la această întoarcere
  assert.equal(takeWelcome(pro, { getItem: () => { throw new Error("blocat"); }, setItem: () => {} }), true);
});

test("funcțiile pregătite de lansare: „disponibile” doar cu activarea efectivă; credite suplimentare legate de server", async () => {
  const { launchStatus, COMPARISON_GROUPS, SUBSCRIPTION_PLANS } = await import("./subscriptionPlansContent.js");
  const { comparisonGroupsWithAiCredits, normalizePlanAiCredits } = await import("../../../features/aiCredits/planAiCredits.js");
  assert.equal(launchStatus(true), "available");
  assert.equal(launchStatus(false), "preparing");
  assert.equal(launchStatus(false, "soon"), "soon");
  // în afara serverului de dezvoltare (build de producție fără comutatoare): rămân „În pregătire” / „În curând”
  const pro = SUBSCRIPTION_PLANS.find((p) => p.code === "pro");
  assert.equal(pro.features.find((f) => f.label === "Categorii și meniuri proprii").status, "preparing");
  // curieratul și facturarea rămân „În pregătire” oricum
  assert.equal(pro.features.find((f) => f.label === "Curierat integrat").status, "preparing");
  assert.equal(pro.features.find((f) => f.label === "Facturare automată").status, "preparing");
  const extraRow = (credits) => comparisonGroupsWithAiCredits(COMPARISON_GROUPS, SUBSCRIPTION_PLANS, credits).flatMap((g) => g.rows).find((r) => r.key === "aiExtraCredits");
  const defaults = { basic: 20, pro: 100, business: 300 };
  assert.equal(extraRow(normalizePlanAiCredits({ purchaseAvailable: false }, defaults)).status, "preparing");
  assert.equal(extraRow(normalizePlanAiCredits({ purchaseAvailable: true }, defaults)).status, undefined);
  // creditele lunare nu au nicio etichetă de stare
  assert.equal(COMPARISON_GROUPS.flatMap((g) => g.rows).find((r) => r.key === "aiMonthlyCredits").status, undefined);
});
