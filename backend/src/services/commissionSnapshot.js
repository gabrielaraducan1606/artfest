// backend/src/services/commissionSnapshot.js
//
// Snapshot-ul PERMANENT al comisionului, scris o singură dată, în tranzacția care plasează
// comanda (ShipmentCommissionSnapshot, 1:1 cu Shipment). După aceea COD, CARD, preview-urile și
// statisticile citesc valorile de aici, nu abonamentul curent. Nu există cod care îl actualizează.
//
// Comenzile fără snapshot (plasate înainte de migrație) rămân pe calculul existent, cu planul
// valabil la data comenzii (effectivePlan.js). Nu se completează retroactiv.
//
// Totul e determinat pe server: din client vin doar coduri / slug-uri, revalidate la checkout.

import { prisma as defaultPrisma } from "../db.js";
import { platformDiscountRuleForNewOrders } from "../config/financialRules.js";
import { COMMISSION_RULES_VERSION } from "../config/subscriptionPlans.js";
import { FLAT_COMMISSION_POLICY_VERSION } from "../config/commissionPolicy.js";
import { isSalesChannel, salesChannelSupported } from "../lib/salesChannel.js";
import { OWN_ATTRIBUTION_RULES_VERSION } from "../config/ownAttribution.js";
import { loadEffectivePlanResolver } from "./effectivePlan.js";
import { isProductEligibleForCampaign } from "./campaignAttribution.js";
import { COMMISSION_GROUP_LABELS, classifyShipmentCommissionItems } from "./shipmentCommissionGroups.js";
import { computeShipmentCommission, vatFromBilling } from "./shipmentCommission.js";

/*
 * Cine a adus comanda (coloană text, nu enum). OWN_DISCOUNT_CODE / OWN_COLLECTION / OWN_CAMPAIGN
 * apar doar pe regulile vechi; cu services/ownAttribution.js pornit, comandă proprie înseamnă
 * OWN_LINK sau, când vor exista domeniile proprii, OWN_DOMAIN.
 */
export const ATTRIBUTION_SOURCES = Object.freeze({
  ARTFEST: "ARTFEST",
  INFLUENCER: "INFLUENCER",
  VENDOR_REFERRAL: "VENDOR_REFERRAL",
  OWN_LINK: "OWN_LINK",
  OWN_DOMAIN: "OWN_DOMAIN",
  OWN_DISCOUNT_CODE: "OWN_DISCOUNT_CODE",
  OWN_COLLECTION: "OWN_COLLECTION",
  OWN_CAMPAIGN: "OWN_CAMPAIGN",
  VENDOR_MANUAL: "VENDOR_MANUAL",
});

/**
 * Termenii de comision ai vendorilor din comandă, ACUM: plan efectiv + TVA. De apelat înainte
 * de tranzacție.
 * @returns {Promise<(vendorId: string) => object>}
 */
export async function loadCommissionTerms(vendorIds, { db = defaultPrisma } = {}) {
  const ids = [...new Set(vendorIds.filter(Boolean).map(String))];

  const [planAt, billings] = await Promise.all([
    loadEffectivePlanResolver(ids, { db }),
    db.vendorBilling.findMany({ where: { vendorId: { in: ids } } }),
  ]);

  const billingByVendorId = new Map(billings.map((b) => [String(b.vendorId), b]));

  return (vendorId) => ({ ...planAt(vendorId), ...vatFromBilling(billingByVendorId.get(String(vendorId))) });
}

// sursa own-sale aplicată efectiv unor itemi, altfel cine a promovat, altfel Artfest
function attributionSourceOf({ shipment, groupLabels, ownSaleByDiscountCode, isManualOrder }) {
  const S = ATTRIBUTION_SOURCES;
  const L = COMMISSION_GROUP_LABELS;

  if (isManualOrder) return S.VENDOR_MANUAL;
  if (groupLabels.has(L.VENDOR_REFERRAL_OWN_SALE)) return ownSaleByDiscountCode ? S.OWN_DISCOUNT_CODE : S.OWN_LINK;
  if (groupLabels.has(L.VENDOR_COLLECTION_OWN_SALE)) return S.OWN_COLLECTION;
  if (groupLabels.has(L.CAMPAIGN)) return S.OWN_CAMPAIGN;
  if (shipment.influencerId) return S.INFLUENCER;
  if (shipment.referrerVendorId) return S.VENDOR_REFERRAL;
  return S.ARTFEST;
}

/**
 * Rândul de snapshot (pur, fără DB), din exact datele scrise pe Shipment / ShipmentItem.
 * ownOrder: undefined = reguli vechi; null = nu e comandă proprie; obiect = atribuirea proprie.
 */
export function buildCommissionSnapshot({
  shipment,
  items,
  currency = "RON",
  terms,
  campaignEligibilityInfo = null,
  ownSaleByDiscountCode = false,
  isManualOrder = false,
  ownOrder,
  // canalul stabilit de RUTA care plasează comanda (lib/salesChannel.js), niciodată de client
  salesChannel = null,
}) {
  // fără linii comisionul ar ieși 0 și ar rămâne așa: mai bine eșuează plasarea
  if (!items?.length) throw new Error("commission_snapshot_items_missing");

  // politica în vigoare la plasare (effectivePlan.js), fixată pe comandă prin rulesVersion
  const flat = terms.commissionFlat === true;
  // canalul trimis de rută trebuie să fie valid; sub politica pe canal e și OBLIGATORIU: fără un canal valid
  // comanda nu se plasează (tranzacția eșuează), în loc să primească un procent ales arbitrar
  if (salesChannel != null && !isSalesChannel(salesChannel)) throw new Error(`commission_sales_channel_invalid:${salesChannel}`);
  const channel = salesChannel ?? null;
  let planCommissionBps = terms.artfestOrdersBps;
  if (terms.commissionByChannel) {
    if (!channel) throw new Error("commission_sales_channel_required");
    planCommissionBps = terms.commissionByChannel[channel];
    if (!Number.isInteger(planCommissionBps)) throw new Error(`commission_sales_channel_rate_missing:${channel}`);
  }
  const policyVersion = flat ? terms.commissionPolicyVersion || FLAT_COMMISSION_POLICY_VERSION : null;

  const earning = computeShipmentCommission({
    shipment,
    items,
    planCommissionBps,
    vatStatus: terms.vatStatus,
    vatRate: terms.vatRate,
    campaignEligibilityInfo,
    // "full" (vendorul nu primește mai puțin din cauza unei reduceri Artfest, comision posibil negativ) doar cu
    // ARTFEST_DISCOUNT_FULL_COVERAGE_ENABLED=true; implicit "capped", ca în producție (config/financialRules.js)
    platformDiscountRule: platformDiscountRuleForNewOrders(),
    flatCommission: flat,
  });

  // produsele eligibile campaniei LA PLASARE: un retur parțial nu citește campania de atunci încolo
  // (sub politica unică campania nu schimbă comisionul -> nimic de reținut)
  earning.campaignProductIds =
    !flat && shipment.campaignCommissionBps != null && campaignEligibilityInfo
      ? [...new Set(items.map((i) => String(i.productId)).filter((id) => isProductEligibleForCampaign(id, campaignEligibilityInfo)))]
      : [];

  // proveniența (statistici): sub politica unică grupurile de bani sunt doar „plan”, deci se citește
  // din clasificarea după atribuire, fără efect asupra sumelor
  const groupLabels = flat
    ? new Set(
        classifyShipmentCommissionItems({ shipment, items, baseCommissionBps: 0, campaignEligibilityInfo })
          .filter((g) => g.items.length)
          .map((g) => g.label)
      )
    : new Set(earning.commissionGroups.map((g) => g.label));
  if (flat) earning.commissionPolicyVersion = policyVersion;
  if (channel) earning.salesChannel = channel;
  const hasPlanItems = groupLabels.has(COMMISSION_GROUP_LABELS.PLAN);
  const hasOwnItems = groupLabels.size > (hasPlanItems ? 1 : 0);

  return {
    shipmentId: shipment.id,
    orderId: shipment.orderId,
    vendorId: String(shipment.vendorId),
    serviceId: shipment.serviceId || null,

    planId: terms.planId,
    planCode: terms.planCode,
    planName: terms.planName,
    planTermsVersion: terms.planTermsVersion,
    subscriptionId: terms.subscriptionId,
    rulesVersion: flat
      ? policyVersion
      : ownOrder === undefined
        ? COMMISSION_RULES_VERSION
        : OWN_ATTRIBUTION_RULES_VERSION,

    orderChannel: hasOwnItems ? (hasPlanItems ? "MIXED" : "OWN") : "ARTFEST",
    attributionSource:
      ownOrder?.source || attributionSourceOf({ shipment, groupLabels, ownSaleByDiscountCode, isManualOrder }),

    salesChannel: channel,

    artfestOrdersBps: terms.artfestOrdersBps,
    ownOrdersBps: terms.ownOrdersBps,
    commissionBps: earning.isMixedCommission ? null : earning.commissionBps,

    currency,
    vatStatus: terms.vatStatus,
    vatRate: terms.vatRate,
    commissionBaseGross: earning.commissionBaseGross,
    platformDiscountGross: earning.platformDiscountGross,
    vendorDiscountGross: earning.vendorDiscountGross,
    commissionBase: earning.commissionBase,
    commissionAmount: earning.commissionAmount,
    platformSubsidyAmount: earning.platformSubsidyAmount,
    commissionNet: earning.commissionNet,
    vendorNet: earning.vendorNet,

    // rezultatul complet (grupuri per procent, baze de referral) - citit ca atare de ledger
    earning: ownOrder
      ? {
          ...earning,
          ownAttribution: {
            source: ownOrder.source,
            since: new Date(ownOrder.since).toISOString(),
            expiresAt: new Date(ownOrder.expiresAt).toISOString(),
          },
        }
      : earning,
  };
}

let warnedMissingClient = false;

/** Scrie snapshot-urile comenzii, în tranzacția ei: ori se salvează comanda cu comisionul, ori deloc. */
export async function saveCommissionSnapshots(tx, snapshots) {
  if (!snapshots.length) return;

  if (!tx.shipmentCommissionSnapshot) {
    // client Prisma generat înainte de migrație: comanda rămâne pe calculul pentru comenzi fără snapshot
    if (!warnedMissingClient) {
      warnedMissingClient = true;
      console.error("[commissionSnapshot] modelul lipsește din clientul Prisma - comenzile se salvează FĂRĂ snapshot");
    }
    return;
  }

  // client generat înainte de migrația salesChannel: câmpul nu se scrie (rămâne doar în earning)
  const data = salesChannelSupported() ? snapshots : snapshots.map(({ salesChannel: _omit, ...row }) => row);
  await tx.shipmentCommissionSnapshot.createMany({ data });
}

// rândul din DB -> forma întoarsă de computeVendorEarningForShipment
export function earningFromSnapshot(row) {
  return {
    ...row.earning,
    orderId: row.orderId,
    currency: row.currency,
    planCode: row.planCode,
    planName: row.planName,
    ownOrdersBps: row.ownOrdersBps,
    attributionSource: row.attributionSource,
    commissionRulesVersion: row.rulesVersion,
    isOrderSnapshot: true,
  };
}

/** Map(shipmentId -> earning fixat la plasare); shipment-urile fără snapshot lipsesc din Map. */
export async function loadSnapshotEarnings(shipmentIds, { db = defaultPrisma } = {}) {
  const ids = shipmentIds.filter(Boolean).map(String);
  if (!ids.length || !db.shipmentCommissionSnapshot) return new Map();

  try {
    const rows = await db.shipmentCommissionSnapshot.findMany({ where: { shipmentId: { in: ids } } });
    return new Map(rows.map((row) => [String(row.shipmentId), earningFromSnapshot(row)]));
  } catch (error) {
    // P2021 = tabelul nu există încă (migrația neaplicată) -> nicio comandă nu are snapshot
    if (error?.code === "P2021") return new Map();
    throw error;
  }
}
