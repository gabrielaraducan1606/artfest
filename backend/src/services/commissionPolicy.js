// backend/src/services/commissionPolicy.js
//
// Ce politică de comision se aplică la un moment dat (config/commissionPolicy.js). Funcții PURE:
// activarea vine din rândul SubscriptionPlan "basic" (meta.commissionPolicy), citit deja de
// effectivePlan.js - fără variabile de mediu, fără interogări în plus.
//
//  - fără activare sau cu o activare invalidă -> politica actuală ("2026-12");
//  - cu activare validă: politica nouă de la effectiveFrom (inclusiv), cea actuală înainte;
//  - doar pentru comenzile NOI: comenzile plasate își păstrează politica din snapshot, iar cele
//    istorice, fără snapshot, rămân pe regula de la data lor (effectivePlan.toHistoricalPlan).

import {
  COMMISSION_POLICIES,
  LEGACY_COMMISSION_POLICY_VERSION,
  SALES_CHANNEL_KEYS,
  channelCommissionBps,
  flatCommissionBps,
} from "../config/commissionPolicy.js";

function parseActivation(raw) {
  if (!raw || typeof raw !== "object") return null;
  const policy = COMMISSION_POLICIES[raw.version];
  const effectiveFrom = raw.effectiveFrom ? new Date(raw.effectiveFrom) : null;
  if (!policy?.flat || !effectiveFrom || Number.isNaN(effectiveFrom.getTime())) return null;
  return { version: policy.version, effectiveFrom };
}

/**
 * Activarea salvată pe planul Basic, validată; null dacă lipsește sau e invalidă.
 * `previous` = activarea înlocuită (o politică deja în vigoare când s-a programat una nouă): rămâne
 * aplicabilă până la data celei noi, ca programarea să nu readucă între timp politica veche.
 */
export function commissionPolicyActivation(basicPlan) {
  const raw = basicPlan?.meta?.commissionPolicy;
  const current = parseActivation(raw);
  if (!current) return null;
  const previous = parseActivation(raw.previous);
  return previous && previous.effectiveFrom < current.effectiveFrom ? { ...current, previous } : current;
}

/**
 * Politica aplicabilă la momentul `at`.
 * @returns {{ version, flat, label, effectiveFrom: Date|null, scheduled: { version, effectiveFrom }|null }}
 *   scheduled = politica nouă programată, încă neintrată în vigoare (pentru afișare)
 */
export function resolveCommissionPolicy(basicPlan, at = new Date()) {
  const activation = commissionPolicyActivation(basicPlan);
  const t = new Date(at).getTime();
  if (activation && activation.effectiveFrom.getTime() <= t) {
    return { ...COMMISSION_POLICIES[activation.version], effectiveFrom: activation.effectiveFrom, scheduled: null };
  }
  const scheduled = activation ? { version: activation.version, effectiveFrom: activation.effectiveFrom } : null;
  const previous = activation?.previous;
  if (previous && previous.effectiveFrom.getTime() <= t) {
    return { ...COMMISSION_POLICIES[previous.version], effectiveFrom: previous.effectiveFrom, scheduled };
  }
  return {
    ...COMMISSION_POLICIES[LEGACY_COMMISSION_POLICY_VERSION],
    effectiveFrom: null,
    scheduled,
  };
}

/**
 * Procentele unui plan sub o politică. legacyRates = cele ale rândului de plan (planCommissionRates),
 * valabile sub politica actuală; sub politica nouă ambele procente sunt procentul unic al planului.
 */
export function ratesUnderPolicy(policy, planCode, legacyRates) {
  if (!policy?.flat) return { ...legacyRates };
  if (policy.byChannel) {
    // artfestOrdersBps = marketplace, ownOrdersBps = domeniul propriu; snapshot-ul alege după salesChannel
    const commissionByChannel = Object.fromEntries(SALES_CHANNEL_KEYS.map((c) => [c, channelCommissionBps(planCode, c, policy.version)]));
    return {
      artfestOrdersBps: commissionByChannel.MARKETPLACE,
      ownOrdersBps: commissionByChannel.OWN_STORE,
      commissionByChannel,
    };
  }
  const bps = flatCommissionBps(planCode);
  return { artfestOrdersBps: bps, ownOrdersBps: bps };
}

// forma publică a procentelor: { basic, pro, business } = procentul marketplace (același contract ca politica
// unică) + ownStoreRates sub politica pe canal (procentul pe domeniul propriu) + manualRates (comenzi introduse manual).
// ownStoreRates.basic e doar protecția tehnică: interfața nu-l afișează (Basic nu are domeniu propriu).
function publicRates(version) {
  const p = COMMISSION_POLICIES[version];
  if (!p.byChannel) return { rates: { ...p.rates }, ownStoreRates: null };
  return { rates: { ...p.rates.MARKETPLACE }, ownStoreRates: { ...p.rates.OWN_STORE }, manualRates: { ...p.rates.VENDOR_MANUAL } };
}

/** Forma publică (API / interfață): fără date interne. */
export function publicCommissionPolicy(policy) {
  const iso = (d) => (d ? new Date(d).toISOString() : null);
  return {
    version: policy.version,
    flat: policy.flat,
    byChannel: Boolean(policy.byChannel),
    effectiveFrom: iso(policy.effectiveFrom),
    ...(policy.flat ? publicRates(policy.version) : { rates: null, ownStoreRates: null }),
    scheduled: policy.scheduled
      ? {
          version: policy.scheduled.version,
          byChannel: Boolean(COMMISSION_POLICIES[policy.scheduled.version].byChannel),
          effectiveFrom: iso(policy.scheduled.effectiveFrom),
          ...publicRates(policy.scheduled.version),
        }
      : null,
  };
}
