// backend/src/ai/commissionPolicyKnowledge.js
//
// Documentația asistentului AI despre comisioane, după politica ÎN VIGOARE (config/commissionPolicy.js).
//
//  - politica actuală: manifestele rămân exact cum sunt (nicio mențiune despre politica nouă, deci
//    nimic nepublicat nu ajunge la furnizori);
//  - după intrarea în vigoare a politicii unice: răspunsurile vechi despre procente (12% / 5% / 3%,
//    comision redus prin campanie, cod sau link propriu) se scot, iar asistentul primește regula nouă.
//
// Politica se citește din planul Basic (aceeași sursă ca checkout-ul), cu un cache de 60 s.

import { prisma as defaultPrisma } from "../db.js";
import {
  CHANNEL_COMMISSION_POLICY_VERSION,
  COMMISSION_POLICIES,
  FINAL_COMMISSION_POLICY_VERSION,
  FLAT_PLAN_COMMISSIONS,
} from "../config/commissionPolicy.js";
import { resolveCommissionPolicy } from "../services/commissionPolicy.js";

const pct = (bps) => `${(bps / 100).toLocaleString("ro-RO", { maximumFractionDigits: 2 })}%`;

export function flatCommissionSummary() {
  const r = FLAT_PLAN_COMMISSIONS;
  return (
    `Comisionul Artfest depinde DOAR de abonament: Basic ${pct(r.basic)}, Pro ${pct(r.pro)}, Business ${pct(r.business)} ` +
    "din vânzări, indiferent de unde a venit clientul (Artfest, linkul, domeniul, codul sau campania ta, orice sursă de trafic). " +
    "Se calculează pe valoarea produselor după reducerile suportate de tine, fără transport; reducerile suportate de Artfest " +
    "nu micșorează suma cuvenită ție. Procentul se fixează la plasarea comenzii: o schimbare de abonament nu modifică " +
    "comenzile deja plasate, iar retururile folosesc valorile comenzii originale. Pe Pro și Business nu se emit facturi " +
    "de comision cu valoare zero. Transportul, procesarea plăților și alte servicii sunt separate de comision."
  );
}

const channelRates = (version) => COMMISSION_POLICIES[version].rates;
// Pro și Business au 0% pe toate canalele (politica finală): un singur mesaj, „0% comision Artfest din vânzări”
const paidZeroEverywhere = (version) => {
  const r = channelRates(version);
  return ["pro", "business"].every((p) => r.MARKETPLACE[p] === 0 && r.OWN_STORE[p] === 0);
};

/** Rezumatul unei politici pe canal de vânzare (2027-02-channel sau 2027-03-final), din procentele ei. */
export function channelCommissionSummary(version = CHANNEL_COMMISSION_POLICY_VERSION) {
  const m = channelRates(version).MARKETPLACE;
  const o = channelRates(version).OWN_STORE;
  const rates = paidZeroEverywhere(version)
    ? `Basic: ${pct(m.basic)} comision pentru comenzile din Artfest Marketplace (magazinul independent pe domeniul propriu nu este ` +
      `disponibil pe Basic). Pro și Business: ${pct(0)} comision Artfest din vânzări, atât în Artfest Marketplace, cât și pe ` +
      "domeniul propriu. "
    : `În Artfest Marketplace: Basic ${pct(m.basic)}, Pro ${pct(m.pro)}, Business ${pct(m.business)}. Pe domeniul propriu ` +
      `(magazinul independent, doar Pro și Business): Pro ${pct(o.pro)}, Business ${pct(o.business)}. `;
  return (
    `Comisionul Artfest depinde de abonament și de canalul de vânzare. ${rates}Canalul îl stabilește platforma la plasarea comenzii, după locul în ` +
    "care a fost plasată (marketplace sau domeniul magazinului), nu după sursa de trafic. Comisionul se calculează pe valoarea " +
    "produselor după reducerile suportate de tine, fără transport și fără costurile procesării plăților; comenzile proprii " +
    "primite în afara marketplace-ului și introduse manual în panou nu au comision Artfest (0%, pe orice plan); reducerile suportate de Artfest nu micșorează suma cuvenită " +
    "ție. Procentul se fixează la plasarea comenzii: o schimbare de abonament nu modifică comenzile deja plasate, iar " +
    "retururile folosesc valorile comenzii originale. Pro și Business pot alege, pentru fiecare magazin, dacă vând și în " +
    "marketplace (Setări → Marketplace și magazine). Transportul, procesarea plăților și serviciile de promovare sunt " +
    "separate de comisionul Artfest din vânzări. Nu se emit facturi de comision fără sume datorate."
  );
}

const channelFaq = (version) => [
  { q: "Cât este comisionul pe Artfest?", a: channelCommissionSummary(version) },
  {
    q: "Ce comision plătesc dacă aduc eu clientul?",
    a: paidZeroEverywhere(version)
      ? `Contează abonamentul și locul în care se plasează comanda, nu de unde vine clientul: pe Basic ${pct(channelRates(version).MARKETPLACE.basic)} în marketplace; pe Pro și Business 0% oriunde (marketplace sau domeniul propriu).`
      : "Contează unde se plasează comanda, nu de unde vine clientul: în marketplace se aplică procentul marketplace, pe domeniul propriu procentul pentru domeniul propriu al abonamentului tău.",
  },
  {
    q: "Plătesc comision pentru comenzile introduse manual?",
    a: "Nu. Comenzile proprii primite în afara marketplace-ului și introduse manual în panou au 0% comision Artfest, pe orice plan. Transportul și procesarea plăților rămân separate.",
  },
  {
    q: "Pot să nu mai apar în marketplace?",
    a: "Da, cu Pro sau Business, pentru fiecare magazin eligibil: Setări → Marketplace și magazine. Comenzile deja plasate nu se schimbă.",
  },
  {
    q: "Unde văd comisionul aplicat contului meu?",
    a: "În Setări → Abonament și plăți și pe fiecare comandă, unde apare comisionul fixat la plasarea ei.",
  },
];

export const CHANNEL_COMMISSION_FAQ = Object.freeze(channelFaq(CHANNEL_COMMISSION_POLICY_VERSION));
export const FINAL_COMMISSION_FAQ = Object.freeze(channelFaq(FINAL_COMMISSION_POLICY_VERSION));
const FAQ_BY_VERSION = { [CHANNEL_COMMISSION_POLICY_VERSION]: CHANNEL_COMMISSION_FAQ, [FINAL_COMMISSION_POLICY_VERSION]: FINAL_COMMISSION_FAQ };

/** Răspunsurile asistentului despre comision, sub politica unică. */
export const FLAT_COMMISSION_FAQ = Object.freeze([
  { q: "Cât este comisionul pe Artfest?", a: flatCommissionSummary() },
  {
    q: "Ce comision plătesc dacă aduc eu clientul?",
    a: "Același procent ca pentru orice altă comandă: comisionul depinde doar de abonamentul tău (Basic 5%, Pro 0%, Business 0%), nu de proveniența clientului.",
  },
  {
    q: "Campaniile, codurile sau linkurile mele reduc comisionul?",
    a: "Nu. Campaniile, codurile și linkurile proprii rămân utile pentru reduceri și statistici (vezi de unde vin clienții), dar nu mai schimbă comisionul.",
  },
  {
    q: "Unde văd comisionul aplicat contului meu?",
    a: "În Setări → Abonament și plăți și pe fiecare comandă, unde apare comisionul fixat la plasarea ei.",
  },
]);

const isCommissionQuestion = (entry) => /comision/i.test(String(entry?.q || ""));
const mentionsCommission = (manifest) => /comision/i.test(JSON.stringify(manifest));

const NOTICE_PREFIX =
  "POLITICA DE COMISION ÎN VIGOARE (are prioritate față de orice altă mențiune despre procente din acest manifest): ";
const FLAT_NOTICE = NOTICE_PREFIX + flatCommissionSummary();
const noticeFor = (policy) => (policy?.byChannel ? NOTICE_PREFIX + channelCommissionSummary(policy.version) : FLAT_NOTICE);

/** Manifestul, adaptat politicii în vigoare. Sub politica actuală întoarce exact obiectul primit. */
export function manifestForCommissionPolicy(manifest, policy) {
  if (!policy?.flat || !manifest || !mentionsCommission(manifest)) return manifest;
  const faq = (manifest.faq || []).filter((entry) => !isCommissionQuestion(entry));
  const policyFaq = policy.byChannel ? FAQ_BY_VERSION[policy.version] || channelFaq(policy.version) : FLAT_COMMISSION_FAQ;
  const addFaq = ["subscriptions-plans", "vendor-campaigns"].includes(manifest.id) ? policyFaq : [];
  return {
    ...manifest,
    description: `${noticeFor(policy)}\n\n${manifest.description || ""}`,
    faq: [...addFaq, ...faq],
  };
}

/** Secțiunea adăugată în dumpul complet (asistentul vendorului), doar sub politica unică. */
export function commissionPolicyPromptSection(policy) {
  return policy?.flat ? `\n\n${noticeFor(policy)}\n` : "";
}

let cache = { at: 0, policy: null };

/** Politica în vigoare acum; la o eroare de citire, politica actuală (comportamentul de azi). */
export async function currentCommissionPolicy({ db = defaultPrisma, now = new Date(), ttlMs = 60_000 } = {}) {
  if (cache.policy && now.getTime() - cache.at < ttlMs) return cache.policy;
  let basicPlan = null;
  try {
    basicPlan = await db.subscriptionPlan.findUnique({ where: { code: "basic" }, select: { code: true, meta: true } });
  } catch {
    basicPlan = null;
  }
  const policy = resolveCommissionPolicy(basicPlan, now);
  cache = { at: now.getTime(), policy };
  return policy;
}

export function resetCommissionPolicyCache() {
  cache = { at: 0, policy: null };
}
