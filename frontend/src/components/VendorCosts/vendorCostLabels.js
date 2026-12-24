// Etichetele unui cost nerecuperabil (VendorCostsPanel), separate ca să poată fi testate fără React.
const KIND = {
  STRIPE_FEE_LOST: "Taxa procesatorului de plăți, nereturnată la rambursare",
  TRANSFER_NOT_RECOVERED: "Sumă nereturnată din plata către vânzător",
};
const PARTY = {
  VENDOR: "Vânzător",
  CUSTOMER: "Cumpărător (anulare / retragere)",
  ARTFEST: "Artfest",
  PAYMENT_PROVIDER: "Procesator plăți",
  UNDETERMINED: "Nestabilit - fără deducere",
};
const STATUS = {
  RECORDED: "Înregistrat (nimic reținut)",
  RECOVERABLE: "De recuperat",
  PARTIALLY_RECOVERED: "Recuperat parțial",
  RECOVERED: "Recuperat",
  ARTFEST_BORNE: "Suportat de Artfest",
  WAIVED: "Anulat de Artfest",
  DISPUTED: "Contestat",
};
const CHANNEL = { MARKETPLACE: "Marketplace", OWN_STORE: "Magazinul propriu", VENDOR_MANUAL: "Comandă manuală" };

export function costLabels(cost = {}) {
  return {
    kind: KIND[cost.kind] || cost.kind || "-",
    party: PARTY[cost.responsibleParty] || cost.responsibleParty || "-",
    status: STATUS[cost.status] || cost.status || "-",
    channel: CHANNEL[cost.salesChannel] || cost.salesChannel || "",
    scope: cost.refundScope === "FULL" ? "Rambursare integrală" : cost.refundScope === "PARTIAL" ? "Rambursare parțială" : "",
  };
}
