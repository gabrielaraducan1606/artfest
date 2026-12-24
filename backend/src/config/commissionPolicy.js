// backend/src/config/commissionPolicy.js
//
// Politicile de comision Artfest - SURSA UNICĂ a procentelor (docs/comisioane-politica-2027.md).
//
//  - "2026-12" (actuală, implicită): procentul depinde de proveniența comenzii - comenzi aduse de
//    Artfest vs. comenzi proprii (cod, colecție, link propriu), campanii cu comision redus. Procentele
//    ei sunt PLAN_COMMISSIONS (config/subscriptionPlans.js), scrise de seed pe rândurile SubscriptionPlan
//    și citite de acolo pentru comenzile istorice. NU se modifică.
//  - "2027-01-flat" (nouă): un singur procent pe plan, indiferent de proveniență, domeniu, cod,
//    campanie sau sursa traficului: Basic 5%, Pro 0%, Business 0%. Atribuirea rămâne înregistrată
//    pentru statistici și marketing, dar nu mai influențează comisionul.
//  - "2027-02-channel" (pregătită, NEACTIVATĂ): procentul depinde de CANALUL în care comanda e finalizată
//    (Order.salesChannel, stabilit de server - lib/salesChannel.js), nu de sursa traficului:
//      marketplace Artfest: 5% pentru orice plan; domeniul propriu: 0% pentru Pro și Business.
//    Atribuirea (orderChannel / attributionSource) rămâne doar pentru statistici. Se activează cu același
//    mecanism (scripts/commissionPolicyActivation.mjs --version=2027-02-channel), după aprobare.
//  - "2027-03-final" (decizia comercială finală, 2026-12-21; NEACTIVATĂ): tot pe canal, dar
//      Basic: 5% în marketplace; Pro și Business: 0% pe toate canalele; comenzile introduse manual: 0% pe orice plan.
//    2027-02-channel rămâne neschimbată (comenzile plasate sub ea o păstrează în snapshot).
//
// Activarea politicii noi NU se face din .env: e o dată de intrare în vigoare salvată în baza de date
// (SubscriptionPlan "basic", meta.commissionPolicy = { version, effectiveFrom }), scrisă doar cu
// scripts/commissionPolicyActivation.mjs. Fără ea (producția azi) rămâne politica actuală.
// Fiecare comandă își fixează politica la plasare (ShipmentCommissionSnapshot.rulesVersion);
// activarea, upgrade-ul sau downgrade-ul nu modifică nicio comandă plasată.

import { COMMISSION_RULES_VERSION, PLAN_COMMISSIONS } from "./subscriptionPlans.js";

export const LEGACY_COMMISSION_POLICY_VERSION = COMMISSION_RULES_VERSION; // "2026-12"
export const FLAT_COMMISSION_POLICY_VERSION = "2027-01-flat";
export const CHANNEL_COMMISSION_POLICY_VERSION = "2027-02-channel";
export const FINAL_COMMISSION_POLICY_VERSION = "2027-03-final";

/** Procentul unic al politicii noi, pe plan (bps; 500 = 5%). Planurile necunoscute = Basic. */
export const FLAT_PLAN_COMMISSIONS = Object.freeze({
  basic: 500,
  pro: 0,
  business: 0,
});

/*
 * Politica pe canal (bps). VENDOR_MANUAL (comanda proprie, primită în afara marketplace-ului și introdusă de
 * furnizor în dashboard) = 0% pe toate planurile, inclusiv Basic (decizie comercială confirmată 2026-12-17:
 * administrarea comenzilor proprii nu se taxează). Transportul și procesarea plăților rămân separate.
 * Basic nu poate vinde pe domeniul propriu (fără drept de publicare); procentul lui OWN_STORE e cel al
 * marketplace-ului, ca o comandă OWN_STORE neașteptată să nu fie niciodată gratuită.
 */
export const SALES_CHANNEL_KEYS = Object.freeze(["MARKETPLACE", "OWN_STORE", "VENDOR_MANUAL"]);

export const CHANNEL_PLAN_COMMISSIONS = Object.freeze({
  MARKETPLACE: Object.freeze({ basic: 500, pro: 500, business: 500 }),
  OWN_STORE: Object.freeze({ basic: 500, pro: 0, business: 0 }),
  VENDOR_MANUAL: Object.freeze({ basic: 0, pro: 0, business: 0 }),
});

/*
 * Politica finală (bps). Basic nu are domeniu propriu (fără drept de publicare): procentul lui OWN_STORE e doar
 * o protecție tehnică (o comandă OWN_STORE neașteptată nu e niciodată gratuită) și NU se afișează nicăieri.
 */
export const FINAL_CHANNEL_PLAN_COMMISSIONS = Object.freeze({
  MARKETPLACE: Object.freeze({ basic: 500, pro: 0, business: 0 }),
  OWN_STORE: Object.freeze({ basic: 500, pro: 0, business: 0 }),
  VENDOR_MANUAL: Object.freeze({ basic: 0, pro: 0, business: 0 }),
});

export const COMMISSION_POLICIES = Object.freeze({
  [LEGACY_COMMISSION_POLICY_VERSION]: Object.freeze({
    version: LEGACY_COMMISSION_POLICY_VERSION,
    flat: false,
    label: "Comision după proveniența comenzii",
    rates: PLAN_COMMISSIONS,
  }),
  [FLAT_COMMISSION_POLICY_VERSION]: Object.freeze({
    version: FLAT_COMMISSION_POLICY_VERSION,
    flat: true,
    label: "Comision unic pe plan, indiferent de proveniența comenzii",
    rates: FLAT_PLAN_COMMISSIONS,
  }),
  // flat = sursa traficului nu contează; byChannel = procentul depinde de canalul comenzii
  [CHANNEL_COMMISSION_POLICY_VERSION]: Object.freeze({
    version: CHANNEL_COMMISSION_POLICY_VERSION,
    flat: true,
    byChannel: true,
    label: "Comision după canalul în care e finalizată comanda (marketplace / domeniul propriu)",
    rates: CHANNEL_PLAN_COMMISSIONS,
  }),
  [FINAL_COMMISSION_POLICY_VERSION]: Object.freeze({
    version: FINAL_COMMISSION_POLICY_VERSION,
    flat: true,
    byChannel: true,
    label: "Basic 5% în marketplace; Pro și Business 0% comision Artfest din vânzări; comenzi manuale 0%",
    rates: FINAL_CHANNEL_PLAN_COMMISSIONS,
  }),
});

/** Codul de bază al unui plan: rândurile arhivate de seed („pro_legacy_14900”) rămân Pro. */
export function basePlanCode(code) {
  return String(code || "basic").split("_legacy_")[0];
}

/** Procentul unic al politicii noi pentru un plan (Basic pentru planurile necunoscute, ex. „premium”). */
export function flatCommissionBps(planCode) {
  const code = basePlanCode(planCode);
  return Object.prototype.hasOwnProperty.call(FLAT_PLAN_COMMISSIONS, code)
    ? FLAT_PLAN_COMMISSIONS[code]
    : FLAT_PLAN_COMMISSIONS.basic;
}

/**
 * Procentul politicii pe canal pentru un plan și un canal. Canal necunoscut / lipsă = MARKETPLACE
 * (procentul standard; niciodată 0% din lipsa informației).
 */
export function channelCommissionBps(planCode, salesChannel, version = CHANNEL_COMMISSION_POLICY_VERSION) {
  // canal necunoscut = eroare: o comandă nouă nu primește un procent ales arbitrar
  if (!SALES_CHANNEL_KEYS.includes(salesChannel)) throw new Error(`sales_channel_invalid:${salesChannel}`);
  const policy = COMMISSION_POLICIES[version];
  if (!policy?.byChannel) throw new Error(`commission_policy_not_by_channel:${version}`);
  const table = policy.rates[salesChannel];
  const code = basePlanCode(planCode);
  return Object.prototype.hasOwnProperty.call(table, code) ? table[code] : table.basic;
}
