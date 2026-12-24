// src/features/commissionPolicy/commissionPolicyView.js
//
// Afișarea comisioanelor după politica ÎN VIGOARE, venită de la server (GET /api/billing/plans ->
// commissionPolicy; sursa: backend/src/config/commissionPolicy.js). Funcții pure, fără API.
//
//  - politica actuală (implicită, inclusiv până răspunde serverul): conținutul din
//    subscriptionPlansContent.js rămâne exact cum e (comenzi aduse de Artfest / comenzi proprii);
//  - politica unică: un singur procent pe plan, „comision Artfest din vânzări”, fără diferențiere după
//    proveniența comenzii. Procentele vin din răspunsul serverului, nu sunt scrise aici.

import { PLAN_TAGLINES } from "../../pages/Vendor/Subscription/subscriptionPlansContent.js";

export const COMMISSION_ROW_KEYS = Object.freeze({ OWN: "commissionOwn", ARTFEST: "commissionArtfest" });

const isBps = (v) => Number.isInteger(v) && v >= 0 && v <= 10000;

export function formatPercent(bps) {
  return `${(Number(bps) / 100).toLocaleString("ro-RO", { maximumFractionDigits: 2 })}%`;
}

const validRates = (rates) => Boolean(rates) && ["basic", "pro", "business"].every((k) => isBps(rates[k]));

/**
 * Răspunsul /api/billing/plans -> { flat, byChannel, version, effectiveFrom, rates, ownStoreRates }
 * (flat=false dacă lipsește ceva). Sub politica pe canal: rates = marketplace, ownStoreRates = domeniul propriu.
 */
export function normalizeCommissionPolicy(response) {
  const p = response?.commissionPolicy;
  const rates = p?.rates;
  const valid = p?.flat === true && validRates(rates);
  if (!valid) return { flat: false, byChannel: false, version: p?.version || null, effectiveFrom: null, rates: null, ownStoreRates: null };
  const byChannel = p.byChannel === true && validRates(p.ownStoreRates);
  if (p.byChannel === true && !byChannel) {
    return { flat: false, byChannel: false, version: p.version || null, effectiveFrom: null, rates: null, ownStoreRates: null };
  }
  return {
    flat: true,
    byChannel,
    version: p.version || null,
    effectiveFrom: p.effectiveFrom || null,
    rates: { ...rates },
    ownStoreRates: byChannel ? { ...p.ownStoreRates } : null,
    // comenzile introduse manual (doar politica pe canal); lipsă = rândul nu se afișează
    manualRates: byChannel && validRates(p.manualRates) ? { ...p.manualRates } : null,
  };
}

// planul plătit are același procent în marketplace și pe domeniul propriu (politica finală: 0% peste tot)
const sameOnBothChannels = (policy, code) => code !== "basic" && ownRate(policy, code) === flatRate(policy, code);

export const MARKETPLACE_COMMISSION_LABEL = "comision în Artfest Marketplace";
export const OWN_STORE_COMMISSION_LABEL = "comision pe domeniul propriu";
const ownRate = (policy, code) => (Object.prototype.hasOwnProperty.call(policy.ownStoreRates, code) ? policy.ownStoreRates[code] : null);

export const LEGACY_COMMISSION_POLICY = Object.freeze({ flat: false, version: null, effectiveFrom: null, rates: null });

// până răspunde serverul: niciun procent afișat (nici cel vechi, nici cel nou), ca să nu „sară” valorile
export const PENDING_COMMISSION_POLICY = Object.freeze({ flat: false, pending: true, version: null, effectiveFrom: null, rates: null });
const PENDING_VALUE = "…";

export const FLAT_COMMISSION_LABEL = "comision Artfest din vânzări";

const flatRate = (policy, code) => (Object.prototype.hasOwnProperty.call(policy.rates, code) ? policy.rates[code] : policy.rates.basic);

/**
 * Cardurile planurilor: sub politica unică, un singur rând „X% comision Artfest din vânzări”, cu 0% evidențiat
 * la planurile plătite. Descrierea Pro („fără comisioane din vânzări”) apare doar dacă Pro are efectiv 0%.
 */
export function plansWithCommissionPolicy(plans, policy) {
  if (policy?.pending) {
    return plans.map((plan) => ({ ...plan, commissions: [{ value: PENDING_VALUE, label: FLAT_COMMISSION_LABEL }] }));
  }
  if (!policy?.flat) return plans;
  if (policy.byChannel) {
    // Basic nu are domeniu propriu: doar rândul marketplace; Pro / Business: ambele canale
    return plans.map((plan) => {
      if (sameOnBothChannels(policy, plan.code)) {
        // același procent pe ambele canale: un singur rând, „X% comision Artfest din vânzări”, 0% evidențiat
        const bps = flatRate(policy, plan.code);
        return {
          ...plan,
          ...(plan.code === "pro" && bps === 0 && { tagline: PLAN_TAGLINES.pro }),
          commissions: [{ value: formatPercent(bps), label: FLAT_COMMISSION_LABEL, highlight: bps === 0 }],
        };
      }
      const own = plan.code === "basic" ? null : ownRate(policy, plan.code);
      return {
        ...plan,
        commissions: [
          { value: formatPercent(flatRate(policy, plan.code)), label: MARKETPLACE_COMMISSION_LABEL, highlight: false },
          ...(own === null ? [] : [{ value: formatPercent(own), label: OWN_STORE_COMMISSION_LABEL, highlight: own === 0 }]),
        ],
      };
    });
  }
  return plans.map((plan) => {
    const bps = flatRate(policy, plan.code);
    const zero = bps === 0 && plan.code !== "basic";
    return {
      ...plan,
      ...(plan.code === "pro" && zero && { tagline: PLAN_TAGLINES.pro }),
      commissions: [{ value: formatPercent(bps), label: FLAT_COMMISSION_LABEL, highlight: zero }],
    };
  });
}

/** Tabelul de comparație: cele două rânduri după proveniență devin un singur rând. */
export function comparisonGroupsWithCommissionPolicy(groups, plans, policy) {
  if (!policy?.flat && !policy?.pending) return groups;
  const keys = new Set(Object.values(COMMISSION_ROW_KEYS));
  return groups.map((group) => {
    const index = group.rows.findIndex((r) => keys.has(r.key));
    if (index < 0) return group;
    const rows = group.rows.filter((r) => !keys.has(r.key));
    if (policy.byChannel) {
      rows.splice(
        index,
        0,
        {
          key: "commissionMarketplace",
          label: "Comision în Artfest Marketplace",
          values: plans.map((p) => `${formatPercent(flatRate(policy, p.code))} comision`),
        },
        {
          key: "commissionOwnStore",
          label: "Comision pe domeniul propriu",
          values: plans.map((p) => (p.code === "basic" ? "—" : `${formatPercent(ownRate(policy, p.code) ?? 0)} comision`)),
        },
        ...(policy.manualRates
          ? [
              {
                key: "commissionManual",
                label: "Comenzi introduse manual",
                values: plans.map((p) => `${formatPercent(policy.manualRates[p.code] ?? policy.manualRates.basic)} comision`),
              },
            ]
          : [])
      );
      return { ...group, rows };
    }
    rows.splice(index, 0, {
      key: "commissionFlat",
      label: "Comision Artfest din vânzări",
      values: plans.map((p) => (policy.pending ? PENDING_VALUE : `${formatPercent(flatRate(policy, p.code))} comision`)),
    });
    return { ...group, rows };
  });
}

/** Subtitlul paginii de abonamente. */
export function plansHeroSubtitle(policy, legacyText) {
  if (policy?.pending) return "Începe gratuit și alege planul potrivit pentru magazinul tău.";
  if (!policy?.flat) return legacyText;
  if (policy.byChannel && sameOnBothChannels(policy, "pro") && sameOnBothChannels(policy, "business") && Math.max(policy.rates.pro, policy.rates.business) === 0) {
    return (
      `Începe gratuit cu Basic, cu ${formatPercent(policy.rates.basic)} comision în Artfest Marketplace. ` +
      "Cu Pro sau Business vinzi cu 0% comision Artfest din vânzări, în marketplace și pe domeniul propriu, " +
      "și alegi dacă vinzi și în marketplace."
    );
  }
  if (policy.byChannel) {
    return (
      `Începe gratuit cu Basic, cu ${formatPercent(policy.rates.basic)} comision în Artfest Marketplace. ` +
      `Cu Pro sau Business ai și magazinul tău pe domeniul propriu, cu ${formatPercent(Math.max(policy.ownStoreRates.pro, policy.ownStoreRates.business))} comision acolo, ` +
      "și alegi dacă vinzi și în marketplace."
    );
  }
  const paid = Math.max(policy.rates.pro, policy.rates.business);
  return (
    `Începe gratuit cu Basic, cu ${formatPercent(policy.rates.basic)} comision Artfest din vânzări. ` +
    (paid === 0
      ? "Cu Pro sau Business vinzi cu 0% comision Artfest din vânzări, oricum ar ajunge clienții la tine."
      : "Comisionul nu depinde de unde vin clienții.")
  );
}

// Basic nu poate vinde pe domeniul propriu: procentul tehnic din backend (protecție) nu se afișează
export const OWN_STORE_UPGRADE_LABEL = "Disponibil cu Pro sau Business";

/**
 * Rândurile despre comision din „Abonamentul tău” (commissions din /api/billing/subscription).
 * ownStoreAvailable=false (Basic): rândul domeniului propriu arată OWN_STORE_UPGRADE_LABEL, nu un procent.
 */
export function subscriptionCommissionFacts(commissions, { ownStoreAvailable = true } = {}) {
  if (!commissions) return [];
  if (commissions.byChannel) {
    const manual = commissions.byChannel?.VENDOR_MANUAL;
    // Pro / Business sub politica finală: 0% pe toate canalele -> un singur rând evidențiat
    if (ownStoreAvailable && commissions.artfestOrdersBps === 0 && commissions.ownOrdersBps === 0 && (manual ?? 0) === 0) {
      return [["Comision Artfest din vânzări", "0% — în Artfest Marketplace, pe domeniul propriu și la comenzile introduse manual"]];
    }
    return [
      ["Comenzi în Artfest Marketplace", `${formatPercent(commissions.artfestOrdersBps)} comision`],
      ["Comenzi pe domeniul propriu", ownStoreAvailable ? `${formatPercent(commissions.ownOrdersBps)} comision` : OWN_STORE_UPGRADE_LABEL],
      ...(Number.isInteger(commissions.byChannel?.VENDOR_MANUAL)
        ? [["Comenzi proprii introduse manual", `${formatPercent(commissions.byChannel.VENDOR_MANUAL)} comision`]]
        : []),
    ];
  }
  if (commissions.flat) return [["Comision Artfest din vânzări", `${formatPercent(commissions.artfestOrdersBps)}, indiferent de proveniența comenzii`]];
  return [
    ["Comenzi aduse de Artfest", `${formatPercent(commissions.artfestOrdersBps)} comision`],
    ["Comenzi proprii eligibile", `${formatPercent(commissions.ownOrdersBps)} comision`],
  ];
}

const dateRo = (iso) => new Date(iso).toLocaleString("ro-RO", { timeZone: "Europe/Bucharest", dateStyle: "medium", timeStyle: "short" });

/**
 * Admin (fișa furnizorului): comisionul pentru comenzile NOI după politica în vigoare + nota despre
 * procentul rândului de plan și politica programată. rawPolicy = commissionPolicy din răspunsul Admin.
 */
export function adminPlanCommissionView({ planCode, planCommissionBps, rawPolicy }) {
  const policy = normalizeCommissionPolicy({ commissionPolicy: rawPolicy });
  const base = String(planCode || "basic").split("_legacy_")[0];
  if (policy.byChannel) {
    const own = base === "basic" ? null : ownRate(policy, base);
    const market = flatRate(policy, base);
    return {
      value:
        own !== null && own === market
          ? `${formatPercent(market)} din vânzări (marketplace și domeniu propriu)`
          : `${formatPercent(market)} marketplace${own === null ? "" : ` · ${formatPercent(own)} domeniu propriu`}`,
      note:
        `Politica pe canal (${policy.version}), în vigoare din ${dateRo(policy.effectiveFrom)}: procentul depinde de locul în care e plasată comanda.` +
        (planCommissionBps != null ? ` Procentul rândului de plan (${formatPercent(planCommissionBps)}) rămâne doar pentru comenzile plasate înainte.` : ""),
    };
  }
  if (policy.flat) {
    return {
      value: formatPercent(flatRate(policy, base)),
      note:
        `Politica unică (${policy.version}), în vigoare din ${dateRo(policy.effectiveFrom)}, indiferent de proveniența comenzii.` +
        (planCommissionBps != null ? ` Procentul rândului de plan (${formatPercent(planCommissionBps)}) rămâne doar pentru comenzile plasate înainte.` : ""),
    };
  }
  const scheduled = rawPolicy?.scheduled;
  return {
    value: planCommissionBps != null ? formatPercent(planCommissionBps) : "—",
    note: scheduled?.effectiveFrom
      ? `Politica actuală (după proveniența comenzii). Programată: ${scheduled.version} din ${dateRo(scheduled.effectiveFrom)}.`
      : "Politica actuală (după proveniența comenzii).",
  };
}
