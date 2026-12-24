// backend/src/services/shipmentCommission.js
//
// Comisionul unui shipment, ca funcție PURĂ (fără DB): aceleași grupuri și aceeași formulă
// pentru snapshot-ul de la plasarea comenzii și pentru comenzile vechi, fără snapshot.
// Baza = doar produsele din shipment; transportul (Shipment.price) nu e citit aici.

import { computeGroupedCommissionBreakdown } from "./commissionCalc.js";
import {
  classifyShipmentCommissionItems,
  collectionReferralItems,
  COMMISSION_GROUP_LABELS,
  isOwnCollectionItem,
} from "./shipmentCommissionGroups.js";

export function round2(n) {
  return Number.parseFloat(Number(n || 0).toFixed(2));
}

const sumField = (items, key) => round2(items.reduce((sum, item) => sum + Number(item[key] || 0), 0));

export const getShipmentPaidGross = (items = []) =>
  items.reduce((sum, item) => sum + Number(item.price || 0) * Number(item.qty || 0), 0);
export const getPlatformDiscountGross = (items = []) => sumField(items, "platformDiscountAmount");
export const getVendorDiscountGross = (items = []) => sumField(items, "vendorDiscountAmount");

/** VendorBilling -> { vatStatus, vatRate } (procent; acceptă 21, "21", "21%", 0.21). */
export function vatFromBilling(billing) {
  const vatStatus = billing?.vatStatus || null;
  const value = Number(String(billing?.vatRate ?? "").trim().replace("%", ""));
  const valid = vatStatus === "payer" && Number.isFinite(value) && value > 0;
  return { vatStatus, vatRate: valid ? (value >= 1 ? value : round2(value * 100)) : 0 };
}

export function computeShipmentCommission({
  shipment,
  items = [],
  planCommissionBps,
  vatStatus = null,
  vatRate = 0,
  campaignEligibilityInfo = null,
  platformDiscountRule = "capped",
  // politica de comision unică: procentul planului pe toți itemii, indiferent de proveniență
  flatCommission = false,
}) {
  const vatFraction = vatRate > 0 ? vatRate / 100 : 0;

  const toBreakdownInput = (group) => {
    const paidGross = getShipmentPaidGross(group.items);
    const platformDiscount = getPlatformDiscountGross(group.items);
    const vendorDiscount = getVendorDiscountGross(group.items);

    return {
      label: group.label,
      commissionBps: group.commissionBps,
      itemCount: group.items.length,
      itemsOriginalGross: round2(paidGross + platformDiscount + vendorDiscount),
      itemsAfterDiscountGross: paidGross,
      platformDiscountAmount: platformDiscount,
      vendorDiscountAmount: vendorDiscount,
      vatFraction,
      platformDiscountRule,
    };
  };

  const classify = (list) =>
    classifyShipmentCommissionItems({
      shipment,
      items: list,
      baseCommissionBps: planCommissionBps,
      campaignEligibilityInfo,
      flat: flatCommission,
    }).map(toBreakdownInput);

  const inputs = classify(items);
  const grouped = computeGroupedCommissionBreakdown(inputs);

  /*
   * Baza remunerației de REFERRAL din colecție (cross-vendor, per item): aceeași formulă,
   * doar pe itemii cu snapshot de colecție. null = referral clasic -> tot shipment-ul.
   */
  const referralItems = collectionReferralItems({ shipment, items });
  let vendorCollectionReferralBase = null;

  if (referralItems) {
    const referral = computeGroupedCommissionBreakdown(classify(referralItems));
    vendorCollectionReferralBase = {
      itemCount: referralItems.length,
      itemsNet: referral.itemsAfterDiscount,
      platformNet: referral.platformNet,
      collectionIdSnapshot: referralItems[0]?.vendorCollectionIdSnapshot || null,
      collectionSlugSnapshot: referralItems[0]?.vendorCollectionSlugSnapshot || null,
    };
  }

  // own-sale din colecție PER ITEM: intrările beneficiului afișat, doar pe itemii din colecție
  const ownCollectionInput = inputs.find(
    (g) =>
      g.label === COMMISSION_GROUP_LABELS.VENDOR_COLLECTION_OWN_SALE &&
      items.some((item) => isOwnCollectionItem(item, shipment))
  );

  const platformDiscountGross = getPlatformDiscountGross(items);
  const vendorDiscountGross = getVendorDiscountGross(items);

  return {
    itemsNet: grouped.itemsAfterDiscount,
    // platformNet = cât reține EFECTIV Artfest (după subvenție) - cifra de facturat
    commissionNet: grouped.platformNet,
    vendorNet: grouped.vendorNet,

    vatStatus,
    vatRate,

    // null de la grupuri (mixt / fără valoare) -> aceeași ordine de afișare ca înainte
    commissionBps:
      grouped.commissionBps ??
      Number(
        flatCommission
          ? planCommissionBps
          : shipment.vendorReferralCommissionOverrideBps ?? shipment.campaignCommissionBps ?? planCommissionBps
      ),
    commissionSource: grouped.commissionSource || "plan",
    commissionFlat: Boolean(flatCommission),
    isMixedCommission: grouped.isMixed,
    commissionGroups: grouped.groups,

    // comisionul standard al planului aplicat acestei comenzi
    planCommissionBps,

    vendorCollectionReferralBase,
    vendorCollectionOwnSaleBase: ownCollectionInput
      ? {
          commissionBaseGross: ownCollectionInput.itemsOriginalGross,
          platformDiscountGross: ownCollectionInput.platformDiscountAmount,
          vendorDiscountGross: ownCollectionInput.vendorDiscountAmount,
          platformDiscountRule,
          actualCommissionNet:
            grouped.groups.find((g) => g.label === ownCollectionInput.label)?.platformNet ?? 0,
        }
      : null,

    campaignId: shipment.campaignId || null,

    platformDiscountRule,
    platformDiscountGross,
    vendorDiscountGross,
    commissionBaseGross: round2(getShipmentPaidGross(items) + platformDiscountGross + vendorDiscountGross),
    itemsAfterDiscount: grouped.itemsAfterDiscount,
    commissionBase: grouped.commissionBase,
    commissionAmount: grouped.commissionAmount,
    platformSubsidyAmount: grouped.platformSubsidyAmount,
    platformNet: grouped.platformNet,
  };
}

/** Totalul pe vendor (CARD) = suma EXACTĂ a comisioanelor fixate pe shipment-uri. */
export function mergeShipmentCommissions(earnings) {
  const sum = (list, key) => round2(list.reduce((total, e) => total + Number(e[key] || 0), 0));
  const SUMMED = [
    "itemCount", "itemsOriginalGross", "itemsAfterDiscount", "commissionBase",
    "commissionAmount", "platformSubsidyAmount", "vendorNet", "platformNet",
  ];

  const byKey = new Map();
  for (const group of earnings.flatMap((e) => e.commissionGroups || [])) {
    const key = `${group.label}:${group.commissionBps}`;
    byKey.set(key, [...(byKey.get(key) || []), group]);
  }

  const groups = [...byKey.values()].map((list) => ({
    label: list[0].label,
    commissionBps: list[0].commissionBps,
    ...Object.fromEntries(SUMMED.map((key) => [key, sum(list, key)])),
  }));

  return {
    isMixed: new Set(groups.map((g) => g.commissionBps)).size > 1,
    commissionBps: groups.length === 1 ? groups[0].commissionBps : null,
    commissionSource: groups.length === 1 ? groups[0].label : groups.length ? "mixed" : null,
    groups,
    commissionBase: sum(earnings, "commissionBase"),
    commissionAmount: sum(earnings, "commissionAmount"),
    platformSubsidyAmount: sum(earnings, "platformSubsidyAmount"),
    vendorNet: sum(earnings, "vendorNet"),
    platformNet: sum(earnings, "platformNet"),
  };
}
