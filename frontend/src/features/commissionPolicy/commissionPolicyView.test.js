// src/features/commissionPolicy/commissionPolicyView.test.js
//
// Afișarea comisioanelor după politica în vigoare (GET /api/billing/plans -> commissionPolicy):
// politica actuală lasă conținutul neschimbat; politica unică arată un singur procent pe plan.
//
// Rulare: node --test src/features/commissionPolicy/commissionPolicyView.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LEGACY_COMMISSION_POLICY,
  adminPlanCommissionView,
  comparisonGroupsWithCommissionPolicy,
  normalizeCommissionPolicy,
  plansHeroSubtitle,
  plansWithCommissionPolicy,
  subscriptionCommissionFacts,
} from "./commissionPolicyView.js";
import { COMPARISON_GROUPS, SUBSCRIPTION_PLANS } from "../../pages/Vendor/Subscription/subscriptionPlansContent.js";
import { ownCodeAdvantage } from "../../pages/Vendor/Subscription/commissionTexts.js";

const FLAT_RESPONSE = {
  commissionPolicy: { version: "2027-01-flat", flat: true, effectiveFrom: "2027-01-01T00:00:00.000Z", rates: { basic: 500, pro: 0, business: 0 }, scheduled: null },
};
const FLAT = normalizeCommissionPolicy(FLAT_RESPONSE);

test("răspuns lipsă, invalid sau pe politica actuală -> politica actuală", () => {
  for (const response of [null, {}, { commissionPolicy: { flat: false, version: "2026-12" } }, { commissionPolicy: { flat: true, rates: { basic: 500 } } }, { commissionPolicy: { flat: true, rates: { basic: -1, pro: 0, business: 0 } } }]) {
    assert.equal(normalizeCommissionPolicy(response).flat, false, JSON.stringify(response));
  }
  assert.deepEqual(FLAT.rates, { basic: 500, pro: 0, business: 0 });
});

test("politica actuală: cardurile, tabelul și subtitlul rămân exact cele din conținut", () => {
  assert.equal(plansWithCommissionPolicy(SUBSCRIPTION_PLANS, LEGACY_COMMISSION_POLICY), SUBSCRIPTION_PLANS);
  assert.equal(comparisonGroupsWithCommissionPolicy(COMPARISON_GROUPS, SUBSCRIPTION_PLANS, LEGACY_COMMISSION_POLICY), COMPARISON_GROUPS);
  assert.equal(plansHeroSubtitle(LEGACY_COMMISSION_POLICY, "text vechi"), "text vechi");
});

test("politica unică: un singur rând de comision pe card, Basic 5%, Pro 0%, Business 0%; restul planului neschimbat", () => {
  const plans = plansWithCommissionPolicy(SUBSCRIPTION_PLANS, FLAT);
  assert.deepEqual(plans.map((p) => [p.code, p.commissions.map((c) => c.value)]), [["basic", ["5%"]], ["pro", ["0%"]], ["business", ["0%"]]]);
  for (const plan of plans) {
    // textul exact cerut: „5% comision Artfest din vânzări”, „0% comision Artfest din vânzări”
    assert.equal(`${plan.commissions[0].value} ${plan.commissions[0].label}`, plan.code === "basic" ? "5% comision Artfest din vânzări" : "0% comision Artfest din vânzări");
    assert.equal(plan.commissions[0].highlight, plan.code !== "basic"); // 0% evidențiat la Pro și Business
    const original = SUBSCRIPTION_PLANS.find((p) => p.code === plan.code);
    // prețurile, oferta și beneficiile nu se schimbă
    for (const key of Object.keys(original).filter((k) => !["commissions", "tagline"].includes(k))) {
      assert.deepEqual(plan[key], original[key], `${plan.code}.${key}`);
    }
  }
  assert.doesNotMatch(JSON.stringify(plans.map((p) => p.commissions)), /proprii|aduse de Artfest/);
  assert.deepEqual(
    plans.map((p) => p.tagline),
    [
      "Pentru cei care vor să înceapă să vândă online, fără costuri lunare.",
      "Pentru afacerile care își doresc propriul magazin online, fără comisioane din vânzări.",
      "Pentru afacerile care vor să se dezvolte și să administreze mai multe magazine online.",
    ]
  );
  // sub politica actuală, Pro are încă 5% la comenzile aduse de platformă: fără „fără comisioane”
  assert.doesNotMatch(SUBSCRIPTION_PLANS.find((p) => p.code === "pro").tagline, /fără comisioane/);
});

test("politica unică: tabelul are un singur rând de comision, în locul celor două după proveniență", () => {
  const groups = comparisonGroupsWithCommissionPolicy(COMPARISON_GROUPS, SUBSCRIPTION_PLANS, FLAT);
  const rows = groups.flatMap((g) => g.rows);
  assert.equal(rows.filter((r) => ["commissionOwn", "commissionArtfest"].includes(r.key)).length, 0);
  const flat = rows.filter((r) => r.key === "commissionFlat");
  assert.equal(flat.length, 1);
  assert.deepEqual(flat[0].values, ["5% comision", "0% comision", "0% comision"]);
  assert.equal(rows.length, COMPARISON_GROUPS.flatMap((g) => g.rows).length - 1);
  assert.match(plansHeroSubtitle(FLAT, "x"), /5% comision Artfest din vânzări.*0% comision Artfest din vânzări/);
});

test("„Abonamentul tău” și textul codurilor proprii, sub fiecare politică", () => {
  assert.deepEqual(subscriptionCommissionFacts(null), []);
  assert.deepEqual(subscriptionCommissionFacts({ artfestOrdersBps: 1200, ownOrdersBps: 500, flat: false }).map((r) => r[0]), ["Comenzi aduse de Artfest", "Comenzi proprii eligibile"]);
  assert.deepEqual(subscriptionCommissionFacts({ artfestOrdersBps: 0, ownOrdersBps: 0, flat: true }), [["Comision Artfest din vânzări", "0%, indiferent de proveniența comenzii"]]);

  const flatText = ownCodeAdvantage({ artfestOrdersBps: 500, ownOrdersBps: 500, flat: true });
  assert.match(flatText, /5% din vânzări pentru toate comenzile/);
  assert.match(flatText, /codul nu schimbă comisionul/);
  assert.doesNotMatch(ownCodeAdvantage({ artfestOrdersBps: 1200, ownOrdersBps: 500 }), /codul nu schimbă comisionul/);
});

test("Admin: procentul comenzilor noi după politica în vigoare, inclusiv planuri arhivate și politica programată", () => {
  const raw = FLAT_RESPONSE.commissionPolicy;
  assert.equal(adminPlanCommissionView({ planCode: "basic", planCommissionBps: 1200, rawPolicy: raw }).value, "5%");
  assert.equal(adminPlanCommissionView({ planCode: "pro_legacy_14900", planCommissionBps: 500, rawPolicy: raw }).value, "0%");
  assert.match(adminPlanCommissionView({ planCode: "pro", planCommissionBps: 500, rawPolicy: raw }).note, /5%\) rămâne doar pentru comenzile plasate înainte/);

  const legacy = adminPlanCommissionView({ planCode: "pro", planCommissionBps: 500, rawPolicy: { version: "2026-12", flat: false, scheduled: null } });
  assert.deepEqual([legacy.value, legacy.note], ["5%", "Politica actuală (după proveniența comenzii)."]);
  const scheduled = adminPlanCommissionView({
    planCode: "basic", planCommissionBps: 1200,
    rawPolicy: { version: "2026-12", flat: false, scheduled: { version: "2027-01-flat", effectiveFrom: "2027-01-01T00:00:00.000Z" } },
  });
  assert.equal(scheduled.value, "12%");
  assert.match(scheduled.note, /Programată: 2027-01-flat/);
  assert.equal(adminPlanCommissionView({ planCode: "basic", planCommissionBps: null, rawPolicy: null }).value, "—");
});

test("până răspunde serverul: niciun procent (nici vechi, nici nou), fără diferențierea după proveniență", async () => {
  const { PENDING_COMMISSION_POLICY } = await import("./commissionPolicyView.js");
  const plans = plansWithCommissionPolicy(SUBSCRIPTION_PLANS, PENDING_COMMISSION_POLICY);
  assert.deepEqual(plans.map((p) => p.commissions.map((c) => c.value)), [["…"], ["…"], ["…"]]);
  const rows = comparisonGroupsWithCommissionPolicy(COMPARISON_GROUPS, SUBSCRIPTION_PLANS, PENDING_COMMISSION_POLICY).flatMap((g) => g.rows);
  assert.deepEqual(rows.find((r) => r.key === "commissionFlat").values, ["…", "…", "…"]);
  const shown = JSON.stringify([plans.map((p) => p.commissions), rows.filter((r) => /comision/i.test(r.label))]);
  assert.doesNotMatch(shown, /\d+%|proprii|aduse de/);
  assert.doesNotMatch(plansHeroSubtitle(PENDING_COMMISSION_POLICY, "comenzi aduse de Artfest sau clienți proprii"), /proprii|%/);
});

/* ---------- politica pe canal (2027-02-channel) - pregătită, neactivată ---------- */

const CHANNEL_RESPONSE = {
  commissionPolicy: {
    version: "2027-02-channel",
    flat: true,
    byChannel: true,
    effectiveFrom: "2027-02-01T00:00:00.000Z",
    rates: { basic: 500, pro: 500, business: 500 },
    ownStoreRates: { basic: 500, pro: 0, business: 0 },
    scheduled: null,
  },
};

test("politica pe canal: carduri cu marketplace + domeniu propriu; Basic doar marketplace", async () => {
  const { normalizeCommissionPolicy, plansWithCommissionPolicy, comparisonGroupsWithCommissionPolicy, plansHeroSubtitle, subscriptionCommissionFacts, adminPlanCommissionView } =
    await import("./commissionPolicyView.js");
  const policy = normalizeCommissionPolicy(CHANNEL_RESPONSE);
  assert.deepEqual([policy.flat, policy.byChannel, policy.ownStoreRates.pro], [true, true, 0]);
  // byChannel fără procentele domeniului propriu -> nicio afirmație (texte de azi)
  assert.equal(normalizeCommissionPolicy({ commissionPolicy: { ...CHANNEL_RESPONSE.commissionPolicy, ownStoreRates: null } }).flat, false);

  const plans = plansWithCommissionPolicy([{ code: "basic" }, { code: "pro" }, { code: "business" }], policy);
  assert.deepEqual(plans[0].commissions.map((c) => c.value), ["5%"]);
  assert.deepEqual(plans[1].commissions.map((c) => `${c.value} ${c.label}`), ["5% comision în Artfest Marketplace", "0% comision pe domeniul propriu"]);
  assert.equal(plans[2].commissions[1].highlight, true);

  const groups = comparisonGroupsWithCommissionPolicy(
    [{ rows: [{ key: "commissionArtfest" }, { key: "commissionOwn" }, { key: "altceva" }] }],
    [{ code: "basic" }, { code: "pro" }],
    policy
  );
  assert.deepEqual(groups[0].rows.map((r) => r.key), ["commissionMarketplace", "commissionOwnStore", "altceva"]);
  assert.deepEqual(groups[0].rows[1].values, ["—", "0% comision"]);
  assert.match(plansHeroSubtitle(policy, "vechi"), /domeniul propriu, cu 0% comision/);
  assert.deepEqual(subscriptionCommissionFacts({ byChannel: { MARKETPLACE: 500 }, flat: true, artfestOrdersBps: 500, ownOrdersBps: 0 }).map((f) => f[0]), ["Comenzi în Artfest Marketplace", "Comenzi pe domeniul propriu"]);
  assert.deepEqual(subscriptionCommissionFacts({ byChannel: { MARKETPLACE: 500, OWN_STORE: 0, VENDOR_MANUAL: 0 }, flat: true, artfestOrdersBps: 500, ownOrdersBps: 0 })[2], ["Comenzi proprii introduse manual", "0% comision"]);
  assert.match(adminPlanCommissionView({ planCode: "pro", planCommissionBps: 1000, rawPolicy: CHANNEL_RESPONSE.commissionPolicy }).value, /5% marketplace · 0% domeniu propriu/);
});

test("politica pe canal: codurile și colecțiile (folosite în marketplace) arată procentul marketplace, nu 0%", async () => {
  const { ownOrdersRate, ownCodeAdvantage } = await import("../../pages/Vendor/Subscription/commissionTexts.js");
  const rates = { artfestOrdersBps: 500, ownOrdersBps: 0, flat: true, byChannel: { MARKETPLACE: 500, OWN_STORE: 0 } };
  assert.equal(ownOrdersRate(rates), "5%");
  assert.match(ownCodeAdvantage(rates), /Artfest Marketplace comisionul este 5%/);
  // politica unică de azi: neschimbat
  assert.equal(ownOrdersRate({ artfestOrdersBps: 0, ownOrdersBps: 0, flat: true, byChannel: null }), "0%");
});

test("politica pe canal: Basic vede „Disponibil cu Pro sau Business” la domeniul propriu; Pro vede procentul", () => {
  const commissions = { byChannel: { MARKETPLACE: 500, OWN_STORE: 500, VENDOR_MANUAL: 0 }, artfestOrdersBps: 500, ownOrdersBps: 500 };
  assert.deepEqual(subscriptionCommissionFacts(commissions, { ownStoreAvailable: false }), [
    ["Comenzi în Artfest Marketplace", "5% comision"],
    ["Comenzi pe domeniul propriu", "Disponibil cu Pro sau Business"],
    ["Comenzi proprii introduse manual", "0% comision"],
  ]);
  assert.equal(subscriptionCommissionFacts({ ...commissions, ownOrdersBps: 0 })[1][1], "0% comision");
});

/* ---------- politica finală (2027-03-final) - Basic 5% marketplace, Pro/Business 0% peste tot ---------- */

const FINAL_RESPONSE = {
  commissionPolicy: {
    version: "2027-03-final",
    flat: true,
    byChannel: true,
    effectiveFrom: "2027-03-01T00:00:00.000Z",
    rates: { basic: 500, pro: 0, business: 0 },
    // basic 500 = protecția tehnică din backend; nu se afișează niciodată
    ownStoreRates: { basic: 500, pro: 0, business: 0 },
    manualRates: { basic: 0, pro: 0, business: 0 },
    scheduled: null,
  },
};

test("politica finală: carduri, tabel, subtitlu - 0% comision Artfest din vânzări evidențiat la Pro și Business", () => {
  const policy = normalizeCommissionPolicy(FINAL_RESPONSE);
  assert.deepEqual(policy.manualRates, { basic: 0, pro: 0, business: 0 });
  const plans = plansWithCommissionPolicy(SUBSCRIPTION_PLANS, policy);
  const byCode = Object.fromEntries(plans.map((p) => [p.code, p]));
  // Basic: doar marketplace, fără niciun procent pentru domeniul propriu
  assert.deepEqual(byCode.basic.commissions.map((c) => `${c.value} ${c.label}`), ["5% comision în Artfest Marketplace"]);
  for (const code of ["pro", "business"]) {
    assert.deepEqual(byCode[code].commissions, [{ value: "0%", label: "comision Artfest din vânzări", highlight: true }], code);
  }
  // prețurile și celelalte beneficii nu se schimbă
  for (const plan of plans) {
    const original = SUBSCRIPTION_PLANS.find((p) => p.code === plan.code);
    const { commissions: _c, tagline: _t, ...rest } = plan;
    const { commissions: _oc, tagline: _ot, ...originalRest } = original;
    assert.deepEqual(rest, originalRest, plan.code);
  }

  const groups = comparisonGroupsWithCommissionPolicy(COMPARISON_GROUPS, SUBSCRIPTION_PLANS, policy);
  const rows = Object.fromEntries(groups[0].rows.map((r) => [r.key || r.label, r.values]));
  assert.deepEqual(rows.commissionMarketplace, ["5% comision", "0% comision", "0% comision"]);
  assert.deepEqual(rows.commissionOwnStore, ["—", "0% comision", "0% comision"]);
  assert.deepEqual(rows.commissionManual, ["0% comision", "0% comision", "0% comision"]);
  assert.deepEqual(rows["Preț lunar"], ["0 lei", "149 lei", "299 lei"]);
  assert.deepEqual(rows["Ofertă de lansare"], [false, "99 lei/lună în primul an, apoi 149 lei", false]);
  assert.equal(groups[0].rows.some((r) => r.key === "commissionOwn" || r.key === "commissionArtfest"), false);

  const hero = plansHeroSubtitle(policy, "vechi");
  assert.match(hero, /Basic, cu 5% comision în Artfest Marketplace/);
  assert.match(hero, /Pro sau Business vinzi cu 0% comision Artfest din vânzări, în marketplace și pe domeniul propriu/);
});

test("politica finală: Abonamentul tău și fișa Admin", () => {
  const pro = { byChannel: { MARKETPLACE: 0, OWN_STORE: 0, VENDOR_MANUAL: 0 }, flat: true, artfestOrdersBps: 0, ownOrdersBps: 0 };
  assert.deepEqual(subscriptionCommissionFacts(pro), [
    ["Comision Artfest din vânzări", "0% — în Artfest Marketplace, pe domeniul propriu și la comenzile introduse manual"],
  ]);
  // Basic: 5% marketplace, domeniul propriu fără procent, manual 0%
  const basic = { byChannel: { MARKETPLACE: 500, OWN_STORE: 500, VENDOR_MANUAL: 0 }, flat: true, artfestOrdersBps: 500, ownOrdersBps: 500 };
  assert.deepEqual(subscriptionCommissionFacts(basic, { ownStoreAvailable: false }), [
    ["Comenzi în Artfest Marketplace", "5% comision"],
    ["Comenzi pe domeniul propriu", "Disponibil cu Pro sau Business"],
    ["Comenzi proprii introduse manual", "0% comision"],
  ]);
  const raw = FINAL_RESPONSE.commissionPolicy;
  assert.equal(adminPlanCommissionView({ planCode: "pro", planCommissionBps: 500, rawPolicy: raw }).value, "0% din vânzări (marketplace și domeniu propriu)");
  assert.equal(adminPlanCommissionView({ planCode: "business_legacy_29900", rawPolicy: raw }).value, "0% din vânzări (marketplace și domeniu propriu)");
  assert.equal(adminPlanCommissionView({ planCode: "basic", rawPolicy: raw }).value, "5% marketplace");
  // codurile / colecțiile în marketplace: procentul marketplace al planului
  assert.match(ownCodeAdvantage({ artfestOrdersBps: 0, ownOrdersBps: 0, flat: true, byChannel: { MARKETPLACE: 0, OWN_STORE: 0 } }), /comisionul este 0%/);
});
